import * as crypto from 'crypto';

export const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

/**
 * Generates a file ID like the ones of the real API: a '1' and 32 base64url chars.
 */
export function generateDriveFileId(): string {
    return '1' + crypto.randomBytes(24).toString('base64url');
}

/** Files that are created in the appDataFolder without an ID have longer IDs: a '1' and 50 chars. */
export function generateAppDataFileId(): string {
    return '1' + crypto.randomBytes(38).toString('base64url').slice(0, 50);
}

export type Space = 'drive' | 'appDataFolder';
export const SPACES: Space[] = ['drive', 'appDataFolder'];

/** The alias of the appDataFolder, it is case sensitive */
export const APP_DATA_FOLDER_ALIAS = 'appDataFolder';

/**
 * The real API answers differently for IDs that can not exist, like 'foobar',
 * and for IDs that could exist but are not known.
 */
export function isWellFormedFileId(id: string): boolean {
    return /^[01][A-Za-z0-9_-]{18,}$/.test(id);
}

/**
 * The parts of a file that can be written by the user. The names are the ones from v3.
 */
export interface FileMetadata {
    name?: string;
    mimeType?: string;
    parents?: string[];
    starred?: boolean;
    trashed?: boolean;
    createdTime?: string;
    modifiedTime?: string;
    properties?: Record<string, string>;
    appProperties?: Record<string, string>;
    /** All other writable fields that are stored without having an effect */
    other?: Record<string, unknown>;
}

export interface DriveFile {
    id: string;
    name: string;
    mimeType: string;
    /** Files have exactly one parent, only the appDataFolder has none */
    parents: string[];
    /** Files can never be moved to another space */
    space: Space;
    version: number;
    starred: boolean;
    /** true if the file or one of its parent folders is in the trash */
    trashed: boolean;
    explicitlyTrashed: boolean;
    createdTime: string;
    modifiedTime: string;
    viewedByMeTime?: string;
    properties?: Record<string, string>;
    appProperties?: Record<string, string>;
    other: Record<string, unknown>;
    content: Buffer;
    /** Returned by v2 alt=media. Changes only when the content is written. */
    mediaEtag: string;
    headRevisionId: string;
    /** The last time in ms that was set by the server as modifiedTime */
    lastWrite: number;
}

export interface DriveChange {
    time: string;
    fileId: string;
    removed: boolean;
    space: Space;
    /** Not set when the file was removed */
    file?: DriveFile;
}

/**
 * The v2 etag is nothing else than the base64 encoded modifiedTime. So it
 * - does not change when the file is starred, trashed or moved
 * - gets an old value again when modifiedTime is set to an old value.
 */
export function getEtag(file: DriveFile): string {
    return `"${Buffer.from(String(Date.parse(file.modifiedTime))).toString('base64url')}"`;
}

/**
 * How long it takes until the files inside of a changed folder are also changed.
 */
export interface PropagationDelays {
    trash: number;
    untrash: number;
    delete: number;
}

export const NO_PROPAGATION_DELAYS: PropagationDelays = { trash: 0, untrash: 0, delete: 0 };

export class DriveStore {
    /** The root folder is not a file that can be fetched, it only exists as parent. */
    readonly rootId = `0A${crypto.randomBytes(8).toString('hex').slice(0, 11)}Uk9PVA`;
    private files = new Map<string, DriveFile>();
    private changes: { fileId: string, time: string, removed: boolean, space: Space }[] = [];
    private appDataFolderId?: string;
    /** The IDs of generateIds with space=appDataFolder, only they can be used for files in the appDataFolder */
    private appDataIds = new Set<string>();

    /**
     * The appDataFolder is created on the first use. It is a folder without parents,
     * that is not listed in the search and can not be changed.
     */
    getAppDataFolder(): DriveFile {
        const existing = this.appDataFolderId && this.files.get(this.appDataFolderId);
        if (existing) return existing;
        const time = new Date().toISOString();
        const folder: DriveFile = {
            id: '1' + crypto.randomBytes(24).toString('base64url').slice(0, 28),
            name: 'App Data',
            mimeType: FOLDER_MIME_TYPE,
            parents: [],
            space: 'appDataFolder',
            version: 1,
            starred: false,
            trashed: false,
            explicitlyTrashed: false,
            createdTime: time,
            modifiedTime: time,
            other: {},
            content: Buffer.alloc(0),
            mediaEtag: this.createMediaEtag(),
            headRevisionId: this.createRevisionId(),
            lastWrite: Date.now()
        };
        this.appDataFolderId = folder.id;
        this.files.set(folder.id, folder);
        this.addChange(folder.id);
        return folder;
    }

    isAppDataFolder(id: string): boolean {
        return id === APP_DATA_FOLDER_ALIAS || (!!this.appDataFolderId && id === this.appDataFolderId);
    }

    /** Replaces the aliases 'root' and 'appDataFolder' with the real IDs */
    resolveId(id: string): string {
        if (id === 'root') return this.rootId;
        if (id === APP_DATA_FOLDER_ALIAS) return this.getAppDataFolder().id;
        return id;
    }

    /** The space of the files in a folder */
    getSpaceOfFolder(folderId: string): Space {
        return folderId === this.rootId ? 'drive' : this.files.get(folderId)?.space || 'drive';
    }

    generateIds(count: number, space: Space): string[] {
        return Array.from({ length: count }, () => {
            const id = generateDriveFileId();
            if (space === 'appDataFolder') this.appDataIds.add(id);
            return id;
        });
    }

    /** The real API knows the space of a generated ID, other IDs can only be used in the drive space */
    isIdOfSpace(id: string, space: Space): boolean {
        return this.appDataIds.has(id) === (space === 'appDataFolder');
    }

    /**
     * The real API uses a base64 encoded signed 32 bit integer that is different for
     * each written content, also when the same content is written again.
     */
    private createMediaEtag(): string {
        return `"${Buffer.from(String(crypto.randomBytes(4).readInt32BE())).toString('base64url')}"`;
    }

    private createRevisionId(): string {
        return '0B' + crypto.randomBytes(36).toString('base64url');
    }

    /**
     * @param isViewed Files are marked as viewed when they are created with content or with v2
     */
    createFile(metadata: FileMetadata & { id?: string }, content?: Buffer, isViewed = !!content): DriveFile {
        const now = Date.now();
        const time = new Date(now).toISOString();
        const parents = metadata.parents?.length ? metadata.parents : [this.rootId];
        const space = this.getSpaceOfFolder(parents[0]);
        const file: DriveFile = {
            id: metadata.id || (space === 'appDataFolder' ? generateAppDataFileId() : generateDriveFileId()),
            name: metadata.name || 'Untitled',
            mimeType: metadata.mimeType || 'application/octet-stream',
            parents,
            space,
            version: 1,
            starred: metadata.starred || false,
            trashed: false,
            explicitlyTrashed: false,
            createdTime: metadata.createdTime || time,
            modifiedTime: metadata.modifiedTime || time,
            viewedByMeTime: isViewed ? time : undefined,
            properties: metadata.properties,
            appProperties: metadata.appProperties,
            other: metadata.other || {},
            content: content || Buffer.alloc(0),
            mediaEtag: this.createMediaEtag(),
            headRevisionId: this.createRevisionId(),
            lastWrite: now
        };
        this.files.set(file.id, file);
        this.addChange(file.id);
        return file;
    }

    /**
     * @param touch Also set the modifiedTime when nothing is changed. This is what v2 does.
     */
    updateFile(
        file: DriveFile,
        metadata: FileMetadata,
        { content, touch = false, delays = NO_PROPAGATION_DELAYS }: { content?: Buffer, touch?: boolean, delays?: PropagationDelays } = {}
    ): DriveFile {
        const { starred, trashed, parents, modifiedTime, ...data } = metadata;
        const isDataChanged = touch || content !== undefined || Object.values(data).some(value => value !== undefined);
        const isChanged = isDataChanged || [starred, trashed, parents, modifiedTime].some(value => value !== undefined);
        if (!isChanged) {
            return file;
        }

        const updated: DriveFile = { ...file, version: file.version + 1 };
        if (data.name) updated.name = data.name;
        if (data.mimeType) updated.mimeType = data.mimeType;
        if (data.properties) updated.properties = { ...file.properties, ...data.properties };
        if (data.appProperties) updated.appProperties = { ...file.appProperties, ...data.appProperties };
        if (data.other) updated.other = { ...file.other, ...data.other };
        if (starred !== undefined) updated.starred = starred;
        if (parents) updated.parents = parents;
        if (trashed !== undefined) {
            updated.trashed = trashed;
            updated.explicitlyTrashed = trashed;
        }
        if (content) {
            updated.content = content;
            updated.mediaEtag = this.createMediaEtag();
            updated.headRevisionId = this.createRevisionId();
        }
        if (isDataChanged) {
            // Never use the same time twice, so that each write has a new etag.
            updated.lastWrite = Math.max(Date.now(), file.lastWrite + 1);
            updated.modifiedTime = new Date(updated.lastWrite).toISOString();
            if (content) updated.viewedByMeTime = updated.modifiedTime;
        }
        if (modifiedTime) updated.modifiedTime = modifiedTime;

        this.files.set(file.id, updated);
        this.addChange(file.id);

        if (trashed !== undefined && trashed !== file.trashed) {
            this.propagate(trashed ? delays.trash : delays.untrash, () => this.updateTrashedOfChildren(file.id));
        }
        return updated;
    }

    private updateTrashedOfChildren(folderId: string) {
        const folder = this.files.get(folderId);
        if (!folder) return;
        for (const child of this.getChildren(folderId)) {
            const trashed = child.explicitlyTrashed || folder.trashed;
            if (trashed !== child.trashed) {
                this.files.set(child.id, { ...child, trashed, version: child.version + 1 });
                this.addChange(child.id);
            }
            this.updateTrashedOfChildren(child.id);
        }
    }

    private getChildren(folderId: string): DriveFile[] {
        return this.listFiles().filter(file => file.parents.includes(folderId));
    }

    private propagate(delay: number, run: () => void) {
        if (delay > 0) {
            setTimeout(run, delay).unref();
        } else {
            run();
        }
    }

    getFile(id: string): DriveFile | undefined {
        return this.files.get(id);
    }

    /**
     * Also deletes everything inside of a folder.
     */
    deleteFile(id: string, delays: PropagationDelays = NO_PROPAGATION_DELAYS): boolean {
        const file = this.files.get(id);
        if (!file) return false;
        this.files.delete(id);
        if (id === this.appDataFolderId) this.appDataFolderId = undefined;
        this.addChange(id, true, file.space);
        this.propagate(delays.delete, () => {
            this.getChildren(id).forEach(child => this.deleteFile(child.id));
        });
        return true;
    }

    /** All files, without the appDataFolder itself */
    listFiles(): DriveFile[] {
        return Array.from(this.files.values()).filter(file => file.id !== this.appDataFolderId);
    }

    clear(): void {
        this.files.clear();
        this.changes = [];
        this.appDataFolderId = undefined;
    }

    private addChange(fileId: string, removed = false, space: Space = this.files.get(fileId)?.space || 'drive') {
        this.changes.push({ fileId, time: new Date().toISOString(), removed, space });
    }

    getStartPageToken(): string {
        return String(this.changes.length + 1);
    }

    /**
     * Returns only the last change of each file, or undefined if the token is invalid.
     */
    getChanges(pageToken: string, pageSize: number, includeRemoved: boolean, spaces: Space[] = SPACES): {
        changes: DriveChange[],
        nextPageToken?: string,
        newStartPageToken?: string
    } | undefined {
        const token = Number(pageToken);
        if (!/^\d+$/.test(pageToken) || token > this.changes.length + 1) return undefined;

        const start = Math.max(0, token - 1);
        const last = new Map<string, number>();
        for (let i = start; i < this.changes.length; i++) {
            last.set(this.changes[i].fileId, i);
        }
        const indexes = Array.from(last.values())
            .sort((a, b) => a - b)
            .filter(i => includeRemoved || !this.changes[i].removed)
            .filter(i => spaces.includes(this.changes[i].space));
        const page = indexes.slice(0, pageSize);
        const isLastPage = page.length === indexes.length;
        return {
            changes: page.map(i => {
                const { fileId, time, removed, space } = this.changes[i];
                return { fileId, time, removed, space, file: removed ? undefined : this.files.get(fileId) };
            }),
            nextPageToken: isLastPage ? undefined : String(page[page.length - 1] + 2),
            newStartPageToken: isLastPage ? this.getStartPageToken() : undefined
        };
    }
}

export const driveStore = new DriveStore();
