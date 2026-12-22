import * as crypto from 'crypto';
import { DriveFile, FOLDER_MIME_TYPE, driveStore, getEtag } from './store';
import { driveStoreUserEmail } from './query';

/**
 * Creates the resources of the v2 and v3 API with all fields.
 * Use sendResource() to send only the default or the selected fields.
 */

type Resource = Record<string, unknown>;

const NAME = 'Mock User';
const PERMISSION_ID = 'mock-permission-id';

export const userV3 = () => ({
    kind: 'drive#user',
    displayName: NAME,
    me: true,
    permissionId: PERMISSION_ID,
    emailAddress: driveStoreUserEmail
});

export const userV2 = () => ({
    kind: 'drive#user',
    displayName: NAME,
    isAuthenticatedUser: true,
    permissionId: PERMISSION_ID,
    emailAddress: driveStoreUserEmail
});

const hash = (algorithm: string, content: Buffer) => crypto.createHash(algorithm).update(content).digest('hex');

const getExtension = (name: string) => /\.([^.]+)$/.exec(name)?.[1] || '';

function getLinks(file: DriveFile, isFolder: boolean) {
    return {
        content: `https://drive.google.com/uc?id=${file.id}&export=download`,
        view: isFolder
            ? `https://drive.google.com/drive/folders/${file.id}`
            : `https://drive.google.com/file/d/${file.id}/view?usp=drivesdk`,
        icon: `https://drive-thirdparty.googleusercontent.com/16/type/${file.mimeType}`
    };
}

export function toV3File(file: DriveFile): Resource {
    const isFolder = file.mimeType === FOLDER_MIME_TYPE;
    const links = getLinks(file, isFolder);
    const extension = getExtension(file.name);
    return {
        kind: 'drive#file',
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        ...file.other,
        starred: file.starred,
        trashed: file.trashed,
        explicitlyTrashed: file.explicitlyTrashed,
        // The appDataFolder has no parents field
        ...(file.parents.length > 0 && { parents: file.parents }),
        ...(file.properties && { properties: file.properties }),
        ...(file.appProperties && { appProperties: file.appProperties }),
        spaces: [file.space],
        version: String(file.version),
        ...(!isFolder && { webContentLink: links.content }),
        webViewLink: links.view,
        iconLink: links.icon,
        hasThumbnail: false,
        thumbnailVersion: '0',
        viewedByMe: !!file.viewedByMeTime,
        ...(file.viewedByMeTime && { viewedByMeTime: file.viewedByMeTime }),
        createdTime: file.createdTime,
        modifiedTime: file.modifiedTime,
        modifiedByMeTime: file.modifiedTime,
        modifiedByMe: true,
        owners: [userV3()],
        lastModifyingUser: userV3(),
        shared: false,
        ownedByMe: true,
        ...(!isFolder && {
            fullFileExtension: extension,
            fileExtension: extension,
            md5Checksum: hash('md5', file.content),
            sha1Checksum: hash('sha1', file.content),
            sha256Checksum: hash('sha256', file.content),
            size: String(file.content.length)
        }),
        quotaBytesUsed: String(file.content.length),
        ...(!isFolder && { headRevisionId: file.headRevisionId }),
        isAppAuthorized: true
    };
}

export function toV2ParentReference(fileId: string, parentId: string, baseUrl: string): Resource {
    return {
        kind: 'drive#parentReference',
        id: parentId,
        selfLink: `${baseUrl}/drive/v2/files/${fileId}/parents/${parentId}`,
        parentLink: `${baseUrl}/drive/v2/files/${parentId}`,
        isRoot: parentId === driveStore.rootId
    };
}

export function toV2File(file: DriveFile, baseUrl: string): Resource {
    const isFolder = file.mimeType === FOLDER_MIME_TYPE;
    const links = getLinks(file, isFolder);
    const selfLink = `${baseUrl}/drive/v2/files/${file.id}`;
    return {
        kind: 'drive#file',
        id: file.id,
        etag: getEtag(file),
        selfLink,
        ...(!isFolder && { webContentLink: links.content }),
        alternateLink: links.view,
        iconLink: links.icon,
        title: file.name,
        mimeType: file.mimeType,
        ...(typeof file.other.description === 'string' && { description: file.other.description }),
        labels: {
            starred: file.starred,
            hidden: false,
            trashed: file.trashed,
            restricted: false,
            viewed: !!file.viewedByMeTime
        },
        createdDate: file.createdTime,
        modifiedDate: file.modifiedTime,
        modifiedByMeDate: file.modifiedTime,
        ...(file.viewedByMeTime && { lastViewedByMeDate: file.viewedByMeTime }),
        parents: file.parents.map(parentId => toV2ParentReference(file.id, parentId, baseUrl)),
        version: String(file.version),
        ...(!isFolder && {
            downloadUrl: `${selfLink}?alt=media&source=downloadUrl`,
            fileExtension: getExtension(file.name),
            md5Checksum: hash('md5', file.content),
            fileSize: String(file.content.length),
            headRevisionId: file.headRevisionId
        }),
        quotaBytesUsed: String(file.content.length),
        ownerNames: [NAME],
        owners: [userV2()],
        lastModifyingUserName: NAME,
        lastModifyingUser: userV2(),
        spaces: [file.space],
        editable: true,
        copyable: !isFolder,
        writersCanShare: true,
        shared: false,
        explicitlyTrashed: file.explicitlyTrashed,
        appDataContents: file.space === 'appDataFolder'
    };
}
