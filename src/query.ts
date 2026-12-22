import { ApiError, ApiVersion, fileNotFound, invalidParameter } from './errors';
import { DriveFile, driveStore, isWellFormedFileId } from './store';

/**
 * Parser for the search queries in the q parameter.
 * Everything that the real API does not understand is a 400 error
 * and must never be ignored, otherwise a wrong query finds too many files.
 */

type Matcher = (file: DriveFile) => boolean;
type Token = { type: 'string' | 'word' | 'symbol', value: string };
type FieldType = 'name' | 'fullText' | 'mimeType' | 'time' | 'boolean' | 'parents' | 'users' | 'sharedWithMe' | 'visibility' | 'properties';
type Field = { type: FieldType, get?: (file: DriveFile) => unknown };

const COMMON_FIELDS: Record<string, Field> = {
    fullText: { type: 'fullText' },
    mimeType: { type: 'mimeType' },
    trashed: { type: 'boolean', get: file => file.trashed },
    starred: { type: 'boolean', get: file => file.starred },
    parents: { type: 'parents' },
    owners: { type: 'users' },
    writers: { type: 'users' },
    readers: { type: 'users' },
    sharedWithMe: { type: 'sharedWithMe' },
    visibility: { type: 'visibility' },
    properties: { type: 'properties', get: file => file.properties }
};
const FIELDS: Record<ApiVersion, Record<string, Field>> = {
    v2: {
        ...COMMON_FIELDS,
        title: { type: 'name' },
        modifiedDate: { type: 'time', get: file => file.modifiedTime },
        lastViewedByMeDate: { type: 'time', get: file => file.viewedByMeTime }
    },
    v3: {
        ...COMMON_FIELDS,
        name: { type: 'name' },
        createdTime: { type: 'time', get: file => file.createdTime },
        modifiedTime: { type: 'time', get: file => file.modifiedTime },
        viewedByMeTime: { type: 'time', get: file => file.viewedByMeTime },
        appProperties: { type: 'properties', get: file => file.appProperties }
    }
};

class SyntaxError extends Error { }

function tokenize(query: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < query.length) {
        const char = query[i];
        if (/\s/.test(char)) {
            i++;
        } else if (char === "'" || char === '"') {
            let value = '';
            for (i++; query[i] !== char; i++) {
                if (i >= query.length) throw new SyntaxError();
                if (query[i] === '\\') {
                    i++;
                    if (!/['"\\]/.test(query[i] || '')) throw new SyntaxError();
                }
                value += query[i];
            }
            i++;
            tokens.push({ type: 'string', value });
        } else {
            const match = /^(?:[A-Za-z][A-Za-z0-9_.]*|!=|<=|>=|[=<>(){}])/.exec(query.slice(i));
            if (!match) throw new SyntaxError();
            tokens.push({ type: /^[A-Za-z]/.test(char) ? 'word' : 'symbol', value: match[0] });
            i += match[0].length;
        }
    }
    return tokens;
}

/**
 * Names are searched by the beginning of their words, not by a substring:
 * 'Hello World' contains 'wor', 'h w' and 'world hello', but not 'orld'.
 * Numbers are only found when they are equal.
 */
export function containsWords(text: string, search: string): boolean {
    const words = search.match(/[\p{L}\p{N}]+/gu);
    if (!words) {
        // An empty search or one like '-' finds all files, but '_' finds nothing
        return !search.includes('_');
    }
    const textWords = new Set<string>();
    for (const word of text.match(/[\p{L}\p{N}]+/gu) || []) {
        textWords.add(word.toLowerCase());
        // 'camelCase' and 'doc42x' are also found by their parts
        for (const part of word.match(/\p{Lu}?\p{Ll}+|\p{Lu}+|\p{N}+|\p{L}+/gu) || []) {
            textWords.add(part.toLowerCase());
        }
    }
    return words.map(word => word.toLowerCase()).every(word => /^\p{N}+$/u.test(word)
        ? textWords.has(word)
        : Array.from(textWords).some(textWord => textWord.startsWith(word))
    );
}

function compare(a: number, operator: string, b: number): boolean {
    switch (operator) {
        case '=': return a === b;
        case '!=': return a !== b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        default: throw new SyntaxError();
    }
}

class Parser {
    private position = 0;

    constructor(private readonly tokens: Token[], private readonly version: ApiVersion) { }

    parse(): Matcher {
        const matcher = this.parseOr();
        if (this.position < this.tokens.length) throw new SyntaxError();
        return matcher;
    }

    private next(type?: Token['type'], value?: string): Token {
        const token = this.tokens[this.position++];
        if (!token || (type && token.type !== type) || (value && token.value !== value)) throw new SyntaxError();
        return token;
    }

    /** Skips the token if it is the given keyword or symbol */
    private skip(value: string): boolean {
        const token = this.tokens[this.position];
        const isSame = !!token && token.type !== 'string' && token.value.toLowerCase() === value;
        if (isSame) this.position++;
        return isSame;
    }

    private parseOr(): Matcher {
        const matchers = [this.parseAnd()];
        while (this.skip('or')) matchers.push(this.parseAnd());
        return file => matchers.some(matcher => matcher(file));
    }

    private parseAnd(): Matcher {
        const matchers = [this.parseNot()];
        while (this.skip('and')) matchers.push(this.parseNot());
        return file => matchers.every(matcher => matcher(file));
    }

    private parseNot(): Matcher {
        if (this.skip('not')) {
            const matcher = this.parseNot();
            return file => !matcher(file);
        }
        if (this.skip('(')) {
            const matcher = this.parseOr();
            this.next('symbol', ')');
            return matcher;
        }
        return this.parseTerm();
    }

    private parseTerm(): Matcher {
        const first = this.next();
        if (first.type === 'string') {
            // 'id' in parents
            if (!this.skip('in')) throw new SyntaxError();
            return this.createInMatcher(this.getField(this.next('word').value), first.value);
        }
        if (first.type !== 'word') throw new SyntaxError();

        const field = this.getField(first.value);
        if (field.type === 'sharedWithMe') {
            if (this.skip('=')) this.parseBoolean();
            // The mock has only one user
            return () => false;
        }
        const operator = this.tokens[this.position]?.value.toLowerCase();
        if (field.type === 'boolean' && operator !== '=' && operator !== '!=') {
            return file => field.get!(file) === true;
        }
        this.position++;
        if (operator === 'has' && field.type === 'properties') {
            return this.parseHas(field);
        }
        if (field.type === 'boolean') {
            const expected = this.parseBoolean();
            return file => (field.get!(file) === expected) === (operator === '=');
        }
        const value = this.next('string').value;
        if (operator === 'in') {
            return field.type === 'name' ? this.createMatcher(field, '=', value) : this.createInMatcher(field, value);
        }
        return this.createMatcher(field, operator, value);
    }

    private getField(name: string): Field {
        const fields = FIELDS[this.version];
        if (!Object.prototype.hasOwnProperty.call(fields, name)) throw new SyntaxError();
        return fields[name];
    }

    private parseBoolean(): boolean {
        const value = this.next('word').value.toLowerCase();
        if (value !== 'true' && value !== 'false') throw new SyntaxError();
        return value === 'true';
    }

    // properties has { key='a' and value='b' }
    private parseHas(field: Field): Matcher {
        const expected: Record<string, string> = {};
        this.next('symbol', '{');
        do {
            const key = this.next('word').value;
            this.next('symbol', '=');
            expected[key] = this.next('string').value;
        } while (this.skip('and'));
        this.next('symbol', '}');
        return file => {
            const properties = field.get!(file) as Record<string, string> | undefined;
            return !!properties && properties[expected.key] !== undefined &&
                (expected.value === undefined || properties[expected.key] === expected.value);
        };
    }

    private createInMatcher(field: Field, value: string): Matcher {
        if (field.type === 'users') {
            // The mock has only one user, who owns all files
            return () => value === 'me' || value === driveStoreUserEmail;
        }
        if (field.type !== 'parents') throw new SyntaxError();
        const parentId = value === 'root' ? driveStore.rootId : value;
        if (!isWellFormedFileId(parentId) && !driveStore.getFile(parentId)) {
            // The real API does not tell the ID here
            throw fileNotFound(this.version, '');
        }
        // The files of a deleted folder are not found anymore, even if they are not deleted yet
        return file => file.parents.includes(parentId) &&
            (parentId === driveStore.rootId || !!driveStore.getFile(parentId));
    }

    private createMatcher(field: Field, operator: string | undefined, value: string): Matcher {
        const lower = value.toLowerCase();
        switch (field.type) {
            case 'name':
                if (operator === '=') return file => file.name.toLowerCase() === lower;
                if (operator === '!=') return file => file.name.toLowerCase() !== lower;
                if (operator === 'contains') return file => containsWords(file.name, value);
                if (operator && /^[<>]=?$/.test(operator)) throw new ApiError(500, 'Internal Error', 'internalError');
                break;
            case 'fullText':
                if (operator === 'contains') {
                    return file => containsWords(`${file.name} ${file.other.description || ''} ${file.content.toString()}`, value);
                }
                break;
            case 'mimeType':
                if (operator === '=') return file => file.mimeType.toLowerCase() === lower;
                if (operator === '!=') return file => file.mimeType.toLowerCase() !== lower;
                if (operator === 'contains') return file => containsWords(file.mimeType, value);
                break;
            case 'time': {
                const time = Date.parse(/T.*(Z|[+-]\d\d:?\d\d)$/.test(value) || !value.includes('T') ? value : value + 'Z');
                if (isNaN(time) || !operator || !/^(!?=|[<>]=?)$/.test(operator)) break;
                return file => {
                    const fileTime = field.get!(file) as string | undefined;
                    return fileTime !== undefined && compare(Date.parse(fileTime), operator, time);
                };
            }
            case 'visibility':
                if (operator === '=') return () => value === 'limited';
                if (operator === '!=') return () => value !== 'limited';
                break;
        }
        throw new SyntaxError();
    }
}

export const driveStoreUserEmail = 'mock@example.com';

export function createQueryMatcher(query: string, version: ApiVersion): Matcher {
    try {
        return new Parser(tokenize(query), version).parse();
    } catch (error) {
        if (error instanceof SyntaxError) {
            throw invalidParameter('q', version === 'v2' ? 'Invalid query' : 'Invalid Value');
        }
        throw error;
    }
}
