import { nextTick, reactive } from "vue";
import type { Pinia } from "pinia";
import { createDiscreteApi } from "naive-ui";
import { useRoleStore } from "@/store/role";
import { migrateLegacyStatBackgrounds, pruneInactiveShuyingPageColumns, useSettingStore } from "@/store/setting";
import { shuyingPagesState } from "@/utils/shuyingPages";
import { isBrowseMode } from "@/utils/browseMode";

/**
 * 无密码的云同步：用户名就是共享键。
 *
 * 数据保存在私有 GitHub 数据仓库 mizukico/monster-helper-data 的
 * rooms/<用户名 SHA-256>.json：每个云用户名单独一个文件，互不影响。
 * 每个文件是 { version: 1, username, updatedAt, data: { roles, accountOrder, table } }。
 * 旧版把所有用户放在 sync.json；新代码只会把它作为未迁移房间的只读后备。
 * table 是统计页的表格设置（当前方案 stat、方案列表 statProfiles、当前方案 key）。
 *
 * 站点内置一枚只授权该数据仓库 Contents 读写的细粒度令牌；访客/设备只需要
 * 输入用户名，不需要自己的 GitHub 账号、令牌或密码。知道用户名的人都能
 * 读取并修改该用户名的云端角色，不要存放敏感信息。
 *
 * 上传前会先读云端版本；如果云端记录自上次同步后已被其他设备修改，
 * 就放弃本次上传，先拉取最新云端内容并提醒用户，避免整份覆盖别人的修改。
 */
const CLOUD_USER_KEY = "mh-cloud-username";
const GITHUB_API = "https://api.github.com";
const CLOUD_REPO = "XinYAN233/monster-helper-data";
const CLOUD_LEGACY_PATH = "sync.json";
const CLOUD_ROOMS_DIR = "rooms";
const CLOUD_BRANCH = "main";
// 由构建期注入；仅授权 mizukico/monster-helper-data 的 Contents 读写。
const CLOUD_DATA_TOKEN = (import.meta.env.VITE_CLOUD_DATA_TOKEN as string | undefined) || "";

export interface RoleSnapshot {
    roles: Role[];
    accountOrder: string[];
    /** 已屏蔽统计的 GUID（后续导入跳过）。旧云端记录可能没有此字段。 */
    blockedGuids?: string[];
    /** 统计页表格设置；旧云端记录可能没有，此时保持本机设置不变。 */
    table?: {
        stat: StatProfileSetting;
        activeStatProfileKey: string;
        statProfiles: StatProfile[];
    };
}
interface CloudUserRecord {
    updatedAt: number;
    data: RoleSnapshot;
}
interface CloudRoot {
    version: number;
    users: Record<string, CloudUserRecord>;
}
interface CloudFile {
    root: CloudRoot;
    sha: string;
}
interface CloudTextFile {
    text: string;
    sha: string;
}
interface LoadedCloudUser {
    record: CloudUserRecord | null;
    /** 已有房间文件时用于更新；还没有房间文件（从旧 sync.json 读取）时为 undefined。 */
    roomSha?: string;
    fromLegacy: boolean;
}

export const cloudSyncState = reactive({
    username: "",
    initialized: false,
    loading: false,
    saving: false,
    error: "",
    lastSyncedAt: 0,
});

let roleStore: ReturnType<typeof useRoleStore> | null = null;
let settingStore: ReturnType<typeof useSettingStore> | null = null;
let applyingRemote = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastRemoteStamp = "";
let lastSyncedSnapshot = "";

const CLOUD_CHANGED_MESSAGE =
    "云端已有其他设备的更新，已先同步最新云端内容；你刚才未上传的本地修改已被云端内容替换，请确认后再重新编辑。";

let showNotice: ((text: string) => void) | null = null;
const notifyCloudChanged = () => {
    if (typeof document === "undefined") return;
    if (!showNotice) {
        const { message } = createDiscreteApi(["message"]);
        showNotice = (text) =>
            message.warning(text, {
                duration: 10000,
                closable: true,
                keepAliveOnHover: true,
            });
    }
    showNotice(CLOUD_CHANGED_MESSAGE);
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const hashString = (value: string) => {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
};

const recordStamp = (record: CloudUserRecord) =>
    `${record.updatedAt}:${hashString(JSON.stringify(record.data))}`;

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const currentState = (): RoleSnapshot => {
    const state: RoleSnapshot = {
        roles: roleStore?.roles ?? [],
        accountOrder: roleStore?.accountOrder ?? [],
        blockedGuids: roleStore?.blockedGuids ?? [],
    };
    if (settingStore) {
        state.table = {
            stat: cloneJson(settingStore.stat),
            activeStatProfileKey: settingStore.activeStatProfileKey,
            statProfiles: cloneJson(settingStore.statProfiles),
        };
    }
    return state;
};
const currentSnapshot = () => JSON.stringify(currentState());
const cloneSnapshot = (): RoleSnapshot => JSON.parse(currentSnapshot()) as RoleSnapshot;

const githubHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${CLOUD_DATA_TOKEN}`,
    Accept: "application/vnd.github+json",
});

const bytesToBase64 = (bytes: Uint8Array) => {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
};

const base64ToBytes = (value: string) => {
    const binary = atob(value.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

const normalizeRoot = (raw: unknown): CloudRoot => {
    if (!raw || typeof raw !== "object") throw new Error("云端数据格式不正确");
    const parsed = raw as Partial<CloudRoot>;
    return {
        version: 1,
        users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
    };
};

const cloudContentsUrl = (path: string) =>
    `${GITHUB_API}/repos/${CLOUD_REPO}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

/**
 * 读一个云端文本文件。GitHub Contents API 对大于 1MB 的文件返回空 content，
 * 这时改用 Git Blob API（单个 blob 上限 100MB）。
 */
const readCloudTextFile = async (path: string): Promise<CloudTextFile | null> => {
    const response = await fetch(`${cloudContentsUrl(path)}?ref=${encodeURIComponent(CLOUD_BRANCH)}`, {
        headers: githubHeaders(),
        cache: "no-store",
    });
    if (response.status === 404) return null;
    if (!response.ok) {
        throw new Error(
            response.status === 401
                ? "GitHub 云端授权失败（令牌可能已过期）"
                : `GitHub 云端读取失败（HTTP ${response.status}）`
        );
    }
    const file = await response.json();
    let encoded = file.content || "";
    if (!encoded) {
        const blobResponse = await fetch(`${GITHUB_API}/repos/${CLOUD_REPO}/git/blobs/${file.sha}`, {
            headers: githubHeaders(),
            cache: "no-store",
        });
        if (!blobResponse.ok) {
            throw new Error(`GitHub 云端读取失败（HTTP ${blobResponse.status}）`);
        }
        const blob = await blobResponse.json();
        encoded = blob.content || "";
    }
    return { text: new TextDecoder().decode(base64ToBytes(encoded)), sha: file.sha as string };
};

const readLegacyCloudFile = async (): Promise<CloudFile | null> => {
    const file = await readCloudTextFile(CLOUD_LEGACY_PATH);
    if (!file) return null;
    return { root: normalizeRoot(JSON.parse(file.text || "{}")), sha: file.sha };
};

const sha256Hex = async (value: string): Promise<string> => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** 每个云用户名对应 rooms/<SHA-256>.json，不再把所有用户塞进一个文件。 */
const getCloudRoomPath = async (username: string): Promise<string> =>
    `${CLOUD_ROOMS_DIR}/${await sha256Hex(username)}.json`;

const normalizeCloudUserRecord = (raw: any): CloudUserRecord => {
    if (!raw || typeof raw !== "object" || !raw.data || !Array.isArray(raw.data.roles)) {
        throw new Error("云端角色数据格式不正确");
    }
    return { updatedAt: Number(raw.updatedAt) || 0, data: raw.data as RoleSnapshot };
};

/**
 * 读取一个云用户名对应的记录。优先房间独立文件；
 * 旧版 sync.json 里还没有迁移出来的用户作为只读后备。
 */
const readCloudUserRecord = async (username: string): Promise<LoadedCloudUser> => {
    const roomFile = await readCloudTextFile(await getCloudRoomPath(username));
    if (roomFile) {
        const raw = JSON.parse(roomFile.text || "{}");
        if (raw.username && raw.username !== username) {
            throw new Error("云端房间文件与用户名不匹配");
        }
        return { record: normalizeCloudUserRecord(raw), roomSha: roomFile.sha, fromLegacy: false };
    }
    const legacy = await readLegacyCloudFile();
    const record = legacy?.root.users[username];
    return {
        record: record ? normalizeCloudUserRecord(record) : null,
        roomSha: undefined,
        fromLegacy: Boolean(record),
    };
};

export type BrowseSnapshotFetchResult =
    | { ok: true; found: true; data: RoleSnapshot; updatedAt: number }
    | { ok: true; found: false }
    | { ok: false; error: string };

/** 浏览窗口一次性读取队友快照；不修改任何云同步状态，也不会自动轮询。 */
export const fetchCloudSnapshotForBrowse = async (rawUsername: string): Promise<BrowseSnapshotFetchResult> => {
    const username = rawUsername.trim();
    if (!username) return { ok: false, error: "请输入队友的房间码" };
    try {
        const { record } = await readCloudUserRecord(username);
        if (!record) return { ok: true, found: false };
        if (!record.data || !Array.isArray(record.data.roles)) {
            return { ok: false, error: `房间「${username}」的云端数据格式不正确` };
        }
        return { ok: true, found: true, data: record.data, updatedAt: record.updatedAt };
    } catch (error) {
        return { ok: false, error: messageOf(error) };
    }
};

const writeCloudRoomFile = async (
    username: string,
    record: CloudUserRecord,
    sha: string | undefined,
    message: string
) => {
    // 紧凑 JSON（不缩进）能显著减小体积；房间文件本身就是一个用户的小文件。
    const payload = JSON.stringify({
        version: 1,
        username,
        updatedAt: record.updatedAt,
        data: record.data,
    });
    const content = bytesToBase64(new TextEncoder().encode(payload));
    const body: Record<string, unknown> = { message, content, branch: CLOUD_BRANCH };
    if (sha) body.sha = sha;
    const response = await fetch(
        cloudContentsUrl(await getCloudRoomPath(username)),
        {
            method: "PUT",
            headers: { ...githubHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }
    );
    if (response.status === 409 || response.status === 422) throw new Error("GitHub_CONFLICT");
    if (!response.ok) {
        throw new Error(
            response.status === 401
                ? "GitHub 云端授权失败（令牌可能已过期）"
                : `GitHub 云端保存失败（HTTP ${response.status}）`
        );
    }
    return (await response.json()) as { content: { sha: string } };
};

const applyCloudRecord = async (record: CloudUserRecord) => {
    if (!roleStore) return;
    const snapshot = record.data;
    if (!snapshot || !Array.isArray(snapshot.roles)) throw new Error("云端角色数据格式不正确");
    let migratedBackgrounds = false;
    applyingRemote = true;
    roleStore.roles = snapshot.roles;
    roleStore.clearCalcCaches();
    roleStore.accountOrder = Array.isArray(snapshot.accountOrder) ? snapshot.accountOrder : [];
    roleStore.blockedGuids = Array.isArray(snapshot.blockedGuids) ? [...snapshot.blockedGuids] : [];
    if (snapshot.table && settingStore) {
        if (snapshot.table.stat) settingStore.stat = cloneJson(snapshot.table.stat);
        if (Array.isArray(snapshot.table.statProfiles)) {
            settingStore.statProfiles = cloneJson(snapshot.table.statProfiles);
        }
        if (typeof snapshot.table.activeStatProfileKey === "string") {
            settingStore.activeStatProfileKey = snapshot.table.activeStatProfileKey;
        }
        migratedBackgrounds = migrateLegacyStatBackgrounds(settingStore);
        if (shuyingPagesState.loaded && !shuyingPagesState.error) {
            pruneInactiveShuyingPageColumns(
                settingStore,
                shuyingPagesState.activePages.map((page) => page.level)
            );
        }
    }
    await nextTick();
    applyingRemote = false;
    lastRemoteStamp = recordStamp(record);
    // 染色迁移改写后的设置还不等于云端记录：保留旧快照作为已同步基线，
    // 让自动保存把迁移结果传回云端。
    lastSyncedSnapshot = migratedBackgrounds ? JSON.stringify(snapshot) : currentSnapshot();
    cloudSyncState.lastSyncedAt = Date.now();
    cloudSyncState.error = "";
    if (migratedBackgrounds) scheduleCloudPush();
};

export const scheduleCloudPush = () => {
    if (isBrowseMode()) return;
    if (!cloudSyncState.initialized || !cloudSyncState.username || applyingRemote || !roleStore) return;
    if (saveTimer) clearTimeout(saveTimer);
    const attempt = () => {
        saveTimer = null;
        if (!cloudSyncState.initialized || !cloudSyncState.username || applyingRemote || !roleStore) return;
        if (cloudSyncState.loading || cloudSyncState.saving) {
            saveTimer = setTimeout(attempt, 300);
            return;
        }
        void pushToCloud();
    };
    saveTimer = setTimeout(attempt, 800);
};

export const pushToCloud = async (force = false) => {
    if (isBrowseMode()) return false;
    if (!roleStore || !cloudSyncState.username) return false;
    if (cloudSyncState.loading || cloudSyncState.saving) return false;
    const username = cloudSyncState.username;
    const snapshot = currentSnapshot();
    if (!force && snapshot === lastSyncedSnapshot) return true;
    cloudSyncState.saving = true;
    cloudSyncState.error = "";
    try {
        const record: CloudUserRecord = {
            updatedAt: Date.now(),
            data: JSON.parse(snapshot) as RoleSnapshot,
        };
        for (let attempt = 0; attempt < 4; attempt++) {
            const { record: remoteRecord, roomSha } = await readCloudUserRecord(username);
            if (remoteRecord && recordStamp(remoteRecord) !== lastRemoteStamp) {
                if (JSON.stringify(remoteRecord.data) === snapshot) {
                    // 内容一致（例如另一台设备刚上传了同样的结果），直接接受远端版本。
                    lastRemoteStamp = recordStamp(remoteRecord);
                    lastSyncedSnapshot = snapshot;
                    cloudSyncState.lastSyncedAt = Date.now();
                    return true;
                }
                // 另一台设备已经改过云端：先同步云端，不拿本地旧快照覆盖它。
                await applyCloudRecord(remoteRecord);
                cloudSyncState.error = CLOUD_CHANGED_MESSAGE;
                notifyCloudChanged();
                return false;
            }
            try {
                await writeCloudRoomFile(username, record, roomSha, `Update roles for ${username}`);
                lastRemoteStamp = recordStamp(record);
                lastSyncedSnapshot = snapshot;
                cloudSyncState.lastSyncedAt = Date.now();
                return true;
            } catch (error) {
                if (error instanceof Error && error.message === "GitHub_CONFLICT" && attempt < 3) continue;
                throw error;
            }
        }
        throw new Error("GitHub 云端写入冲突，请稍后重试");
    } catch (error) {
        cloudSyncState.error = messageOf(error);
        return false;
    } finally {
        cloudSyncState.saving = false;
        if (roleStore && currentSnapshot() !== lastSyncedSnapshot && !applyingRemote) {
            scheduleCloudPush();
        }
    }
};

export const pullFromCloud = async (force = false) => {
    if (isBrowseMode()) return { ok: false as const, reason: "browse-mode" };
    if (!roleStore || !cloudSyncState.username) return { ok: false as const, reason: "no-user" };
    if (cloudSyncState.loading || cloudSyncState.saving) return { ok: false as const, reason: "busy" };
    cloudSyncState.loading = true;
    cloudSyncState.error = "";
    try {
        const { record } = await readCloudUserRecord(cloudSyncState.username);
        if (!record) return { ok: true as const, found: false as const };
        if (!force && recordStamp(record) === lastRemoteStamp) {
            return { ok: true as const, found: true as const, unchanged: true as const };
        }
        // 本地有未保存的修改时，下一次自动保存会处理；不要用旧云端数据覆盖本地。
        if (!force && lastSyncedSnapshot && currentSnapshot() !== lastSyncedSnapshot) {
            return { ok: false as const, reason: "local-dirty" };
        }
        await applyCloudRecord(record);
        return { ok: true as const, found: true as const, changed: true as const };
    } catch (error) {
        cloudSyncState.error = messageOf(error);
        return { ok: false as const, reason: "error", error: cloudSyncState.error };
    } finally {
        cloudSyncState.loading = false;
    }
};

export const connectCloudUser = async (rawUsername: string) => {
    if (isBrowseMode()) return { ok: false as const, reason: "browse-mode" };
    if (!roleStore) return { ok: false as const, reason: "not-initialized" };
    const username = rawUsername.trim();
    if (!username) return { ok: false as const, reason: "empty" };
    if (cloudSyncState.loading || cloudSyncState.saving) return { ok: false as const, reason: "busy" };
    // 切换用户名前，先确保当前用户名的本地修改已经存回云。
    if (cloudSyncState.username && currentSnapshot() !== lastSyncedSnapshot) {
        const saved = await pushToCloud();
        if (!saved) return { ok: false as const, reason: "save-failed", error: cloudSyncState.error };
    }
    cloudSyncState.loading = true;
    cloudSyncState.error = "";
    try {
        const { record } = await readCloudUserRecord(username);
        if (!record) return { ok: true as const, found: false as const };
        await applyCloudRecord(record);
        cloudSyncState.username = username;
        localStorage.setItem(CLOUD_USER_KEY, username);
        return { ok: true as const, found: true as const };
    } catch (error) {
        cloudSyncState.error = messageOf(error);
        return { ok: false as const, reason: "error", error: cloudSyncState.error };
    } finally {
        cloudSyncState.loading = false;
    }
};

export const createCloudUser = async (rawUsername: string) => {
    if (isBrowseMode()) return { ok: false as const, reason: "browse-mode" };
    if (!roleStore) return { ok: false as const, reason: "not-initialized" };
    const username = rawUsername.trim();
    if (!username) return { ok: false as const, reason: "empty" };
    if (cloudSyncState.loading || cloudSyncState.saving) return { ok: false as const, reason: "busy" };
    if (cloudSyncState.username && currentSnapshot() !== lastSyncedSnapshot) {
        const saved = await pushToCloud();
        if (!saved) return { ok: false as const, reason: "save-failed", error: cloudSyncState.error };
    }
    cloudSyncState.loading = true;
    cloudSyncState.error = "";
    try {
        const record: CloudUserRecord = { updatedAt: Date.now(), data: cloneSnapshot() };
        for (let attempt = 0; attempt < 4; attempt++) {
            const { record: existing } = await readCloudUserRecord(username);
            if (existing) return { ok: true as const, exists: true as const };
            try {
                await writeCloudRoomFile(username, record, undefined, `Create cloud user ${username}`);
                cloudSyncState.username = username;
                localStorage.setItem(CLOUD_USER_KEY, username);
                lastRemoteStamp = recordStamp(record);
                lastSyncedSnapshot = currentSnapshot();
                cloudSyncState.lastSyncedAt = Date.now();
                return { ok: true as const, created: true as const };
            } catch (error) {
                if (error instanceof Error && error.message === "GitHub_CONFLICT" && attempt < 3) continue;
                throw error;
            }
        }
        throw new Error("GitHub 云端写入冲突，请稍后重试");
    } catch (error) {
        cloudSyncState.error = messageOf(error);
        return { ok: false as const, reason: "error", error: cloudSyncState.error };
    } finally {
        cloudSyncState.loading = false;
    }
};

export const disconnectCloud = async () => {
    if (isBrowseMode()) return false;
    if (!roleStore) return false;
    if (cloudSyncState.username && currentSnapshot() !== lastSyncedSnapshot) {
        const saved = await pushToCloud();
        if (!saved) return false;
    }
    cloudSyncState.username = "";
    localStorage.removeItem(CLOUD_USER_KEY);
    lastRemoteStamp = "";
    lastSyncedSnapshot = "";
    cloudSyncState.lastSyncedAt = 0;
    cloudSyncState.error = "";
    return true;
};

export const initCloudSync = (pinia: Pinia) => {
    // 浏览窗口绝不能进入日常云同步：不读自己的云用户名、不启动轮询、不挂自动保存。
    if (isBrowseMode()) return;
    if (cloudSyncState.initialized) return;
    roleStore = useRoleStore(pinia);
    settingStore = useSettingStore(pinia);
    cloudSyncState.username = (localStorage.getItem(CLOUD_USER_KEY) || "").trim();
    cloudSyncState.initialized = true;

    roleStore.$subscribe(() => {
        if (!applyingRemote) scheduleCloudPush();
    });
    settingStore.$subscribe(() => {
        if (!applyingRemote) scheduleCloudPush();
    });

    if (cloudSyncState.username) {
        void pullFromCloud();
    }

    const refreshWhenVisible = () => {
        if (document.visibilityState !== "visible") return;
        if (!cloudSyncState.username || cloudSyncState.loading || cloudSyncState.saving) return;
        void pullFromCloud();
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    pollTimer = setInterval(refreshWhenVisible, 30000);
};
