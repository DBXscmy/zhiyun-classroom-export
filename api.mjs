const CLASSROOM = 'https://classroom.zju.edu.cn';
const EDUCATION = 'https://education.cmc.zju.edu.cn';
const API = 'https://yjapi.cmc.zju.edu.cn';
const REPLAY_TYPES = new Set(['course_live', 'video', 'olive']);
const EXPORT_TYPE = '1,2'; // PPT 课件和语音识别原文。
const POLL_INTERVAL_MS = 10000;
const POLL_LIMIT = 18;

export class LoginError extends Error {}

export function parseSiteToken(value) {
    if (typeof value !== 'string') return null;
    let decoded = value.trim();
    for (let attempt = 0; attempt < 2 && decoded.includes('%'); attempt++) {
        try {
            decoded = decodeURIComponent(decoded);
        } catch {
            break;
        }
    }
    const serialized = decoded.replace(/\\"/g, '"');
    const token = (serialized.match(/i:\d+;s:\d+:"_token";i:\d+;s:\d+:"([^"\r\n]+)";/)?.[1]
        ?? decoded.replace(/^"|"$/g, '')).trim().replace(/^Bearer\s+/i, '');
    return /^[A-Za-z0-9._~+/-]{12,8192}=*$/.test(token) && !/^undefined|null$/i.test(token) ? token : null;
}

function readSitePage() {
    if (!['https://classroom.zju.edu.cn', 'https://education.cmc.zju.edu.cn'].includes(location.origin)) return null;
    const url = new URL(location.href);
    const fragmentQuery = url.hash.split('?')[1] ?? '';
    return {
        cookies: document.cookie.split(';').map(entry => entry.trim())
            .filter(entry => entry.startsWith('_token=')).map(entry => entry.slice('_token='.length)),
        urlToken: url.searchParams.get('token') ?? new URLSearchParams(fragmentQuery).get('token'),
    };
}

function readSiteAuthorization() {
    if (!['https://classroom.zju.edu.cn', 'https://education.cmc.zju.edu.cn'].includes(location.origin)) return null;
    const root = document.querySelector('#app');
    if (!root) return null;
    for (const element of [root, ...root.children, ...root.querySelectorAll('header, nav')]) {
        const headers = element.__vue__?.$http?.defaults?.headers;
        const authorization = headers?.get?.('Authorization') ?? headers?.Authorization ?? headers?.authorization ??
            headers?.common?.Authorization ?? headers?.common?.authorization;
        if (typeof authorization === 'string' && authorization.trim() !== 'Bearer') return authorization;
    }
    return null;
}

export async function browserToken() {
    // 先沿用网站自己的取值顺序，再尝试页面已经配置的 Authorization。
    const tabs = await chrome.tabs.query({ url: [`${CLASSROOM}/*`, `${EDUCATION}/*`] });
    tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    let readableTabs = 0;
    for (const tab of tabs) {
        const target = { tabId: tab.id };
        const [pageResult, headerResult] = await Promise.allSettled([
            chrome.scripting.executeScript({ target, func: readSitePage }),
            chrome.scripting.executeScript({ target, world: 'MAIN', func: readSiteAuthorization }),
        ]);
        if (pageResult.status === 'fulfilled' || headerResult.status === 'fulfilled') readableTabs++;
        const page = pageResult.status === 'fulfilled' ? pageResult.value[0]?.result : null;
        const header = headerResult.status === 'fulfilled' ? headerResult.value[0]?.result : null;
        const token = [...(page?.cookies ?? []), page?.urlToken, header].map(parseSiteToken).find(Boolean);
        if (token) return token;
    }

    const hosts = [CLASSROOM, EDUCATION, API].map(origin => new URL(origin).hostname);
    const cookies = (await chrome.cookies.getAll({ name: '_token' })).filter(cookie => {
        const domain = cookie.domain.replace(/^\./, '');
        return hosts.some(host => host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`)));
    });
    const token = cookies.map(cookie => parseSiteToken(cookie.value)).find(Boolean);
    if (token) return token;

    const version = chrome.runtime.getManifest().version;
    if (tabs.length === 0) {
        throw new LoginError(`未找到当前 Edge 配置中的智云课堂标签页。请保留已登录页面再重新读取（扩展 ${version}）。`);
    }
    if (readableTabs === 0) {
        throw new LoginError(`找到 ${tabs.length} 个智云课堂相关标签页，但 Edge 未允许扩展读取。请检查扩展对智云课堂站点的访问权限（扩展 ${version}）。`);
    }
    throw new LoginError(`已读取 ${readableTabs} 个智云课堂相关标签页，但未取得课程接口的登录信息（扩展 ${version}，识别到 ${cookies.length} 个站点登录 Cookie）。`);
}

function positiveId(value) {
    const id = String(value ?? '');
    return /^\d+$/.test(id) && Number(id) > 0 ? id : null;
}

function safeTitle(value, fallback) {
    return String(value ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
        .slice(0, 85).replace(/[. ]+$/, '') || fallback;
}

function flattenSessions(entries) {
    if (Array.isArray(entries)) return entries.flatMap(flattenSessions);
    if (!entries || typeof entries !== 'object') return [];
    if (entries.type === 'chapter' || entries.child) return flattenSessions(entries.child);
    if (entries.id != null || entries.sub_id != null || entries.type != null) return [entries];
    return Object.values(entries).flatMap(flattenSessions);
}

function replaySessions(entries, courseId) {
    const sessions = new Map();
    for (const item of entries) {
        const id = positiveId(item.sub_id) ?? positiveId(item.id);
        const itemCourseId = positiveId(item.course_id);
        const type = item.sub_type || item.type;
        const status = item.sub_status ?? item.status;
        if (!id || (itemCourseId && itemCourseId !== courseId)) continue;
        if (item.show === 'no' || item.sub_show === 'no') continue;
        if (type && !REPLAY_TYPES.has(type)) continue;
        if (status != null && status !== '' && Number(status) !== 6) continue;
        if (!type && Number(status) !== 6) continue;
        const prerequisite = item.precondition_type;
        const emptyPrerequisite = Array.isArray(prerequisite) ? !prerequisite.length : /^\[\s*\]$/.test(prerequisite);
        if (prerequisite && !emptyPrerequisite && item.precondition_time != null && Number(item.precondition_time) <= 0) continue;

        const title = String(item.sub_title || item.title || `课次 ${id}`);
        if (!sessions.has(id)) sessions.set(id, { id, title, filename: `${safeTitle(title, '课次')} [${id}].docx` });
    }
    return [...sessions.values()];
}

function parseCourse(item) {
    const id = positiveId(item?.Id ?? item?.id);
    if (!id) return null;
    const teachers = item.Teachers ?? item.teachers;
    const teacherList = Array.isArray(teachers)
        ? teachers.map(teacher => teacher?.Realname ?? teacher?.realname).filter(Boolean).join('、')
        : '';
    return {
        id,
        title: String(item.Title ?? item.title ?? `课程 ${id}`),
        term: String(item.TermName ?? item.term_name ?? ''),
        teacher: String(teacherList || item.Teacher || item.realname || ''),
    };
}

function cancelled(signal) {
    signal?.throwIfAborted();
}

function wait(milliseconds, signal) {
    cancelled(signal);
    return new Promise((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, milliseconds);
        signal?.addEventListener('abort', abort, { once: true });
    });
}

function requestSignal(signal, timeout) {
    const timeoutSignal = AbortSignal.timeout(timeout);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function reportNetworkError(error, signal) {
    cancelled(signal);
    if (error.name === 'TimeoutError') throw new Error('智云请求超时，请重试。');
    throw new Error('无法连接智云接口，请检查网络后重试。');
}

export class ClassroomClient {
    #token;

    constructor(token) {
        this.#token = token;
    }

    async #json(origin, path, { params, headers, signal } = {}) {
        const url = new URL(path, origin);
        if (url.origin !== origin) throw new Error('智云接口地址无效。');
        for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value);
        let response;
        try {
            response = await fetch(url, {
                headers: {
                    Accept: 'application/json, text/plain, */*',
                    'Accept-Language': 'zh_cn',
                    Authorization: `Bearer ${this.#token}`,
                    ...headers,
                },
                credentials: origin === CLASSROOM ? 'include' : 'omit',
                redirect: 'manual', cache: 'no-store',
                signal: requestSignal(signal, 25000),
            });
        } catch (error) {
            reportNetworkError(error, signal);
        }
        if (response.type === 'opaqueredirect' || [401, 403, 419].includes(response.status)) {
            throw new LoginError('智云拒绝了当前会话。请确认网页端仍已登录，并重新读取课程。');
        }
        if (!response.ok) throw new Error(`智云接口返回 HTTP ${response.status}。`);
        try {
            const result = await response.json();
            if (result && typeof result === 'object' && !Array.isArray(result)) return result;
        } catch (error) {
            cancelled(signal);
            if (error.name !== 'SyntaxError') reportNetworkError(error, signal);
        }
        throw new Error('智云接口未返回预期的数据。');
    }

    async myCourses() {
        const courses = new Map();
        const pageSize = 50;
        for (let page = 1; ; page++) {
            const result = await this.#json(EDUCATION, '/personal/courseapi/vlabpassportapi/v1/account-profile/course', {
                params: { nowpage: page, 'per-page': pageSize, force_mycourse: 0 },
                headers: { 'X-Requested-With': 'XMLHttpRequest' },
            });
            const listing = result.params?.result;
            const rows = listing?.data?.length ? listing.data : (listing?.models ?? listing?.data);
            if (!Array.isArray(rows)) throw new Error('智云未返回“我的课程”目录，请确认登录状态。');
            if (!rows.length) return [...courses.values()];

            const before = courses.size;
            for (const row of rows) {
                const course = parseCourse(row);
                if (course) courses.set(course.id, course);
            }
            if (courses.size === before) throw new Error('智云重复返回同一页课程，请重新读取。');
            const lastPage = Number(listing.last_page ?? listing.meta?.last_page);
            const total = Number(listing.total ?? listing.meta?.total);
            const effectiveSize = Number(listing.per_page) || pageSize;
            if ((lastPage > 0 && page >= lastPage) || (total >= 0 && courses.size >= total) ||
                (!lastPage && !(total >= 0) && rows.length < effectiveSize)) return [...courses.values()];
        }
    }

    async profile(signal) {
        const result = await this.#json(CLASSROOM, '/userapi/v1/infosimple', { signal });
        const user = result.params;
        const tenant = positiveId(user?.tenant_id);
        if (!user?.account || !tenant) throw new LoginError('无法读取智云账号信息。请重新登录智云课堂。');
        return { account: String(user.account), tenant, admin: user.roles?.[0]?.code === 'admin' };
    }

    async sessions(course, user, signal) {
        // 播放页的“课程目录”直接返回回放课次和 sub_id，课程详情中的目录可能按章节聚合。
        let catalogueRows;
        let catalogueError;
        try {
            const catalogue = await this.#json(API, '/courseapi/v2/course/catalogue', {
                params: { course_id: course.id }, signal,
            });
            const listing = catalogue.result?.data ?? catalogue.data;
            if (!Array.isArray(listing)) throw new Error('播放页未返回可识别的目录。');
            catalogueRows = flattenSessions(listing);
        } catch (error) {
            if (error instanceof LoginError || signal?.aborted) throw error;
            catalogueError = error.message;
        }
        const replays = replaySessions(catalogueRows ?? [], course.id);
        if (replays.length) return { replays };

        const result = await this.#json(API, '/courseapi/v3/multi-search/get-course-detail', {
            params: { course_id: course.id, sub_type: '', student: user.account }, signal,
        });
        if (Number(result.code) !== 0 || !result.data) {
            throw new Error('未能读取课程目录。');
        }
        const { sub_list: groups, origin_sub_list: flat } = result.data;
        const rows = flattenSessions([flat, groups]);
        const catalogueNote = catalogueError ? `播放页目录读取失败（${catalogueError}）` : `播放页目录 ${catalogueRows.length} 条`;
        return {
            replays: replaySessions(rows, course.id),
            diagnostic: `${catalogueNote}，课程详情 ${rows.length} 条`,
        };
    }

    async exportSession(course, session, user, directory, signal) {
        cancelled(signal);
        try {
            const existing = await directory.getFileHandle(session.filename);
            if ((await existing.getFile()).size > 0) return '已存在，跳过';
        } catch (error) {
            if (error.name !== 'NotFoundError') throw error;
        }

        const subId = session.id;
        if (!user.admin) {
            const permission = await this.#json(CLASSROOM, `/coursesourceapi/course/study-auth/${course.id}/${subId}`, {
                headers: { 'Tenant-Id': user.tenant, username: user.account }, signal,
            });
            if (Number(permission.code) !== 200 || ![true, 1, '1', 'true'].includes(permission.data?.hasPermission)) {
                return '无观看权限';
            }
        }
        const info = await this.#json(CLASSROOM, '/courseapi/v3/portal-home-setting/get-sub-info', {
            params: { course_id: course.id, sub_id: subId }, signal,
        });
        const detail = info.data;
        if (Number(info.code) !== 0 || !detail) throw new Error('无法读取课次。');
        if (Number(detail.is_export) !== 1 || detail.course_type !== 'multi' ||
            !REPLAY_TYPES.has(detail.sub_type) || Number(detail.sub_status) !== 6) return '未开放回放导出';

        const statusPath = '/courseapi/v2/export/get-courseware-status';
        const statusOptions = { params: { sub_id: subId, type: EXPORT_TYPE, get_source_url: '1' }, signal };
        const pending = result => [1, 200].includes(Number(result.code));
        let status = await this.#json(API, statusPath, statusOptions);
        if (pending(status)) {
            const job = await this.#json(API, '/courseapi/v2/export/export-async', {
                params: { sub_id: subId, export_type: 'courseware', type: EXPORT_TYPE }, signal,
            });
            if (Number(job.code) !== 0) throw new Error(`智云未能生成课件（${job.code ?? '无状态码'}）。`);
            for (let attempt = 0; attempt < POLL_LIMIT && pending(status); attempt++) {
                await wait(POLL_INTERVAL_MS, signal);
                status = await this.#json(API, statusPath, statusOptions);
            }
        }
        if (pending(status)) throw new Error('课件生成超时，稍后可重试。');
        if (Number(status.code) !== 0 || !status.data?.path_name) {
            throw new Error(`智云未返回课件（${status.code ?? '无状态码'}）。`);
        }

        const source = new URL(status.data.path_name, API);
        if (source.origin !== API || !source.pathname.startsWith('/sourceapi/') ||
            !/\.docx$/i.test(status.data.file_name || source.pathname)) {
            throw new Error('智云未返回预期的 Word 下载地址。');
        }
        let blob;
        try {
            const response = await fetch(source, {
                credentials: 'omit', redirect: 'error', signal: requestSignal(signal, 90000),
            });
            if (response.ok) blob = await response.blob();
            else throw new ResponseError(response.status);
        } catch (error) {
            if (error instanceof ResponseError) throw error;
            reportNetworkError(error, signal);
        }

        const signature = new DataView(await blob.slice(0, 4).arrayBuffer());
        if (signature.byteLength !== 4 || signature.getUint32(0) !== 0x504b0304) {
            throw new Error('智云返回的文件格式有误。');
        }
        cancelled(signal);
        const file = await directory.getFileHandle(session.filename, { create: true });
        try {
            const writable = await file.createWritable({ mode: 'exclusive' });
            await blob.stream().pipeTo(writable, { signal });
        } catch (error) {
            if ((await file.getFile()).size === 0) await directory.removeEntry(session.filename);
            throw error;
        }
        return '已保存';
    }
}

class ResponseError extends Error {
    constructor(status) {
        super(`课件下载返回 HTTP ${status}。`);
    }
}

export function courseFolder(course) {
    return `${safeTitle(course.title, '课程')} [${course.id}]`;
}
