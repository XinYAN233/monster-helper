import { decodeBinaryLuaTable, loadSqlJs, resolveGameRootFromDirectory, type MonsterSkillRecord } from "./monsterSkillsDb";

/**
 * 茗伊角色统计的百战剩余次数。
 *
 * 每个角色目录的 <my#data>/<GUID>@zhcn_hd/userdata/userdata.db 是一个普通
 * SQLite（表 data(key, value)），键 MY_RoleStatistics_RoleStat.tAlertTodayVal
 * 的 value 是茗伊的二进制 Lua table：{ v = ..., d = { time, nTime, monster = { [1], [2] } } }。
 *
 * 茗伊的 monster 字段来自两个 buff：索引 1 是剩余随机前进次数，索引 2 是
 * 剩余定向转移次数（满次数 12+6）。它按周刷新，周一 7:00（中国时间）重置。
 * 注意：茗伊只在当日首次加载时把这份记录写进 userdata.db，所以它是登录快照，
 * 同一场登录内打完后的变化要等下次登录刷新文件。
 */
export const MINGYI_PROGRESS_KEY = "MY_RoleStatistics_RoleStat.tAlertTodayVal";
export const MINGYI_DATA_ROOT_SEGMENTS = ["bin", "zhcn_hd", "interface", "my#data"];

const WEEK_SECONDS = 7 * 24 * 3600;
const CHINA_OFFSET_SECONDS = 8 * 3600;
// 周一 7 点刷新；零点前后仍属于上一周。
const WEEK_START_SHIFT_SECONDS = 7 * 3600;
/** 每周初始剩余次数：12 次随机前进、6 次定向转移。 */
export const FULL_MONSTER_RANDOM = 12;
export const FULL_MONSTER_DIRECTED = 6;

/** 当前百战周开始时间（周一 7:00，中国时间）对应的 Unix 秒。 */
export const getMonsterWeekStart = (nowSeconds: number): number => {
    const shifted = nowSeconds + CHINA_OFFSET_SECONDS;
    const date = new Date(shifted * 1000);
    const day = date.getUTCDay(); // 0 = 周日
    const hours = date.getUTCHours();
    const sinceMonday = (day + 6) % 7;
    let startShifted =
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday, 0, 0, 0) / 1000 +
        WEEK_START_SHIFT_SECONDS;
    if (day === 1 && hours < 7) startShifted -= WEEK_SECONDS;
    return startShifted - CHINA_OFFSET_SECONDS;
};

/** 快照是否仍属于当前百战周。 */
export const isMonsterProgressCurrent = (
    progress: MonsterProgress | null | undefined,
    nowSeconds = Math.floor(Date.now() / 1000)
): boolean => {
    if (!progress || !Number.isFinite(progress.time)) return false;
    const weekStart = getMonsterWeekStart(nowSeconds);
    return progress.time >= weekStart && progress.time < weekStart + WEEK_SECONDS;
};

/** 两个次数都消耗完（0+0）才算自动完成。 */
export const isMonsterProgressFinished = (progress: Pick<MonsterProgress, "random" | "directed">): boolean =>
    progress.random <= 0 && progress.directed <= 0;

/** 根据本周快照给出进度复选框应当显示的状态；过期快照返回 null（不改动手动状态）。 */
export const getMonsterProgressCdValue = (
    progress: MonsterProgress | null | undefined,
    nowSeconds = Math.floor(Date.now() / 1000)
): boolean | null => {
    if (!isMonsterProgressCurrent(progress, nowSeconds)) return null;
    return isMonsterProgressFinished(progress!);
};

export const formatMonsterProgressText = (progress: Pick<MonsterProgress, "random" | "directed">) =>
    `定向 ${progress.directed} · 随机 ${progress.random}`;

export const getMonsterProgressStatusText = (progress: Pick<MonsterProgress, "random" | "directed">) =>
    isMonsterProgressFinished(progress) ? "已完成" : "未打完";

/**
 * 只有部分消耗（既不是满次数 12+6，也不是 0+0）才自动写进度备注。
 * 返回 null 表示不应保留自动备注。
 */
export const getMonsterProgressAutoRemark = (
    progress: Pick<MonsterProgress, "random" | "directed">
): string | null => {
    const full =
        progress.random === FULL_MONSTER_RANDOM && progress.directed === FULL_MONSTER_DIRECTED;
    const empty = progress.random === 0 && progress.directed === 0;
    if (full || empty) return null;
    return `${progress.directed}定${progress.random}随`;
};

/** 去掉茗伊自动写的进度备注；不会动用户手写的备注。 */
export const clearMonsterProgressAutoRemark = (role: Role) => {
    if (role.cdRemarkAuto !== undefined && role.cdRemark === role.cdRemarkAuto) role.cdRemark = "";
    delete role.cdRemarkAuto;
};

/**
 * 把本周茗伊快照写进角色：更新进度勾选和「x定y随」备注。
 * 自动备注只在原备注为空或仍是上次自动写入内容时更新；用户手写的备注不会被覆盖。
 */
export const applyMonsterProgressToRole = (role: Role, progress: MonsterProgress) => {
    role.monsterProgress = { ...progress };
    const cdValue = getMonsterProgressCdValue(role.monsterProgress);
    if (cdValue !== null) role.cd = cdValue;

    const autoRemark = getMonsterProgressAutoRemark(progress);
    if (autoRemark === null) {
        clearMonsterProgressAutoRemark(role);
        return;
    }
    if (!role.cdRemark || role.cdRemark === role.cdRemarkAuto) {
        role.cdRemark = autoRemark;
        role.cdRemarkAuto = autoRemark;
    }
};

/**
 * 兼容上一版只自动改进度、还没有自动备注的角色：刷新页面后，
 * 已保存的本周部分次数也要补上「x定y随」。已有手写/自动备注的不动。
 */
export const fillLegacyMonsterProgressAutoRemarks = (roles: Role[]): boolean => {
    let changed = false;
    for (const role of roles) {
        if (role.cdRemark || role.cdRemarkAuto !== undefined) continue;
        const progress = role.monsterProgress;
        if (!progress || !isMonsterProgressCurrent(progress)) continue;
        const autoRemark = getMonsterProgressAutoRemark(progress);
        if (!autoRemark) continue;
        role.cdRemark = autoRemark;
        role.cdRemarkAuto = autoRemark;
        changed = true;
    }
    return changed;
};

/** 解析一个茗伊 userdata.db；没有 tAlertTodayVal 或 monster 字段时返回 null。 */
export const parseMingyiProgressDatabase = async (buffer: ArrayBuffer): Promise<MonsterProgress | null> => {
    const SQL = await loadSqlJs();
    const db = new SQL.Database(new Uint8Array(buffer));
    try {
        const result = db.exec(`SELECT value FROM data WHERE key = '${MINGYI_PROGRESS_KEY}'`);
        if (!result.length || !result[0].values.length) return null;
        const raw = result[0].values[0][0];
        if (!(raw instanceof Uint8Array)) return null;
        const root = decodeBinaryLuaTable(raw);
        const record = root.d && typeof root.d === "object" ? root.d : root;
        const monster = record.monster;
        if (!monster || typeof monster !== "object") return null;
        const random = Number(monster["1"]);
        const directed = Number(monster["2"]);
        const time = Number(record.time ?? record.nTime);
        if (
            !Number.isFinite(random) ||
            !Number.isFinite(directed) ||
            !Number.isFinite(time) ||
            random < 0 ||
            directed < 0 ||
            time <= 0
        ) {
            return null;
        }
        return { random, directed, time };
    } finally {
        db.close();
    }
};

/** 读取 <SeasunGame>/Game/JX3/bin/zhcn_hd/interface/my#data/<GUID>@zhcn_hd/userdata/userdata.db。 */
export const readMingyiProgressFileFromDirectory = async (root: any, guid: string): Promise<File | null> => {
    if (!/^\d+$/.test(guid)) return null;
    let current = root;
    try {
        current = await resolveGameRootFromDirectory(root);
        for (const segment of MINGYI_DATA_ROOT_SEGMENTS) current = await current.getDirectoryHandle(segment);
        current = await current.getDirectoryHandle(`${guid}@zhcn_hd`);
        current = await current.getDirectoryHandle("userdata");
        const handle = await current.getFileHandle("userdata.db");
        return await handle.getFile();
    } catch {
        return null;
    }
};

/**
 * 自动读取的文件指纹：所有角色的茗伊 userdata.db 大小和修改时间。
 * 茗伊改写快照但怪物技能库/背包库没变时，也必须触发一次自动导入。
 */
export const readMingyiProgressSignatureFromDirectory = async (root: any): Promise<string> => {
    let dataDir = root;
    try {
        dataDir = await resolveGameRootFromDirectory(root);
        for (const segment of MINGYI_DATA_ROOT_SEGMENTS) dataDir = await dataDir.getDirectoryHandle(segment);
    } catch {
        return "mingyi-missing";
    }
    const parts: string[] = [];
    try {
        for await (const [name, handle] of dataDir.entries()) {
            if (handle.kind !== "directory" || !/^\d+@zhcn_hd$/.test(name)) continue;
            try {
                const userdata = await handle.getDirectoryHandle("userdata");
                const dbHandle = await userdata.getFileHandle("userdata.db");
                const file = await dbHandle.getFile();
                parts.push(`${name}:${file.size}:${file.lastModified}`);
            } catch {
                // 这个角色没有 userdata.db 时跳过
            }
        }
    } catch {
        return "mingyi-unreadable";
    }
    parts.sort();
    return parts.length ? parts.join("|") : "mingyi-empty";
};

export interface MingyiProgressAttachResult {
    /** 读到且属于当前百战周的角色数。 */
    attached: number;
    /** 没有茗伊数据文件或没有 monster 字段的角色数。 */
    missing: number;
    /** 有快照但属于上一周或更早的角色数。 */
    stale: number;
    /** 文件存在但读取/解析失败的角色数。 */
    failed: number;
}

/**
 * 把各角色的茗伊剩余次数附到导入记录上。
 * 只有当前百战周的记录才会保留；已检查但没有可用记录的角色写 null，
 * 让导入时清掉上一周遗留的自动次数。
 */
export const attachMingyiProgressToRecords = async (
    records: MonsterSkillRecord[],
    root: any,
    nowSeconds = Math.floor(Date.now() / 1000)
): Promise<MingyiProgressAttachResult> => {
    const result: MingyiProgressAttachResult = { attached: 0, missing: 0, stale: 0, failed: 0 };
    for (const record of records) {
        record.monsterProgress = null;
        const file = await readMingyiProgressFileFromDirectory(root, record.guid);
        if (!file) {
            result.missing++;
            continue;
        }
        try {
            const progress = await parseMingyiProgressDatabase(await file.arrayBuffer());
            if (!progress) {
                result.missing++;
                continue;
            }
            if (!isMonsterProgressCurrent(progress, nowSeconds)) {
                result.stale++;
                continue;
            }
            record.monsterProgress = progress;
            result.attached++;
        } catch {
            result.failed++;
        }
    }
    return result;
};
