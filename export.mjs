import { browserToken, ClassroomClient, courseFolder, LoginError } from './api.mjs';

const element = id => document.getElementById(id);
const reload = element('reload');
const courseStatus = element('course-status');
const courseList = element('courses');
const chooseFolder = element('choose-folder');
const folderLabel = element('folder');
const start = element('start');
const cancel = element('cancel');
const selection = element('selection');
const results = element('results');
const runStatus = element('run-status');
const progress = element('progress');
const events = element('events');

let courses = [];
const checked = new Set();
let folder;
let controller;

function refreshControls() {
    const busy = Boolean(controller);
    reload.disabled = busy;
    chooseFolder.disabled = busy;
    courseList.disabled = busy;
    start.disabled = busy || !folder || !checked.size;
    cancel.hidden = !busy;
    selection.textContent = `已选 ${checked.size} 门课`;
}

function renderCourses() {
    const entries = courses.map(course => {
        const label = document.createElement('label');
        label.className = 'course';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = checked.has(course.id);
        input.addEventListener('change', () => {
            if (input.checked) checked.add(course.id);
            else checked.delete(course.id);
            refreshControls();
        });
        const content = document.createElement('span');
        content.textContent = course.title;
        const detail = [course.term, course.teacher].filter(Boolean).join(' · ');
        if (detail) {
            const meta = document.createElement('small');
            meta.textContent = detail;
            content.append(meta);
        }
        label.append(input, content);
        return label;
    });
    courseList.replaceChildren(...entries);
    courseList.hidden = !entries.length;
}

async function loadCourses() {
    reload.disabled = start.disabled = courseList.disabled = true;
    courseStatus.classList.remove('error');
    courseStatus.textContent = '正在读取课程…';
    try {
        const api = new ClassroomClient(await browserToken());
        courses = await api.myCourses();
        const available = new Set(courses.map(course => course.id));
        for (const id of checked) if (!available.has(id)) checked.delete(id);
        courseStatus.textContent = courses.length ? `共 ${courses.length} 门课` : '当前账号的课程列表为空。';
    } catch (error) {
        courses = [];
        checked.clear();
        courseStatus.classList.add('error');
        courseStatus.textContent = error.message;
    } finally {
        renderCourses();
        refreshControls();
    }
}

function log(text, failed = false) {
    const item = document.createElement('li');
    item.textContent = text;
    item.classList.toggle('error', failed);
    events.append(item);
}

chooseFolder.addEventListener('click', async () => {
    try {
        folder = await window.showDirectoryPicker({ mode: 'readwrite', id: 'zhiyun-export' });
        folderLabel.textContent = folder.name || '已选择目录';
        folderLabel.classList.remove('error');
    } catch (error) {
        if (error.name !== 'AbortError') {
            folderLabel.textContent = '无法打开目录。请在桌面版 Edge 选择可写入的普通文件夹。';
            folderLabel.classList.add('error');
        }
    }
    if (!reload.disabled) refreshControls();
});

reload.addEventListener('click', loadCourses);
cancel.addEventListener('click', () => {
    controller?.abort();
    cancel.disabled = true;
    runStatus.textContent = '正在停止…';
});

start.addEventListener('click', async () => {
    if (controller || !folder || !checked.size) return;
    const selected = courses.filter(course => checked.has(course.id));
    controller = new AbortController();
    const { signal } = controller;
    cancel.disabled = false;
    events.replaceChildren();
    progress.removeAttribute('value');
    results.hidden = false;
    runStatus.textContent = '正在读取所选课程的课次…';
    refreshControls();

    try {
        await navigator.locks.request('zhiyun-course-export', { ifAvailable: true }, async lock => {
            if (!lock) throw new Error('另一个扩展标签页正在导出课件。');
            const api = new ClassroomClient(await browserToken());
            const user = await api.profile(signal);
            const jobs = [];
            let failedCourses = 0;
            for (const course of selected) {
                signal.throwIfAborted();
                try {
                    const { replays, diagnostic } = await api.sessions(course, user, signal);
                    if (!replays.length) {
                        log(`${course.title} · 没有可处理的回放课次（${diagnostic}，课程编号 ${course.id}）`);
                        continue;
                    }
                    const directory = await folder.getDirectoryHandle(courseFolder(course), { create: true });
                    for (const session of replays) jobs.push({ course, session, directory });
                } catch (error) {
                    if (error instanceof LoginError || signal.aborted) throw error;
                    failedCourses++;
                    log(`${course.title} · ${error.message}`, true);
                }
            }

            let cursor = 0;
            let done = 0;
            let saved = 0;
            let skipped = 0;
            let failed = 0;
            let sessionError;
            progress.max = jobs.length || 1;
            progress.value = 0;
            runStatus.textContent = `已找到 ${jobs.length} 个课次。`;

            async function worker() {
                while (!signal.aborted && cursor < jobs.length) {
                    const { course, session, directory } = jobs[cursor++];
                    const title = `${course.title} · ${session.title}`;
                    try {
                        const outcome = await api.exportSession(course, session, user, directory, signal);
                        if (outcome === '已保存') saved++;
                        else skipped++;
                        log(`${title} · ${outcome}`);
                    } catch (error) {
                        if (signal.aborted) return;
                        if (error instanceof LoginError) {
                            sessionError = error;
                            controller.abort();
                            return;
                        }
                        failed++;
                        log(`${title} · ${error.message}`, true);
                    }
                    progress.value = ++done;
                    runStatus.textContent = `已处理 ${done}/${jobs.length} 个课次`;
                }
            }

            await Promise.all([worker(), worker()]);
            if (sessionError) throw sessionError;
            const summary = `保存 ${saved} 份，跳过 ${skipped} 份，失败 ${failed} 个课次、${failedCourses} 门课程`;
            runStatus.textContent = signal.aborted ? `已停止。${summary}。` : `导出结束。${summary}。`;
        });
    } catch (error) {
        runStatus.textContent = error.name === 'AbortError' ? '已停止。' : error.message;
        if (error.name !== 'AbortError') log(error.message, true);
    } finally {
        controller = undefined;
        refreshControls();
    }
});

loadCourses();
