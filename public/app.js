import { connectPage, createPageClient } from '/colink-browser.mjs';
const $ = id => document.getElementById(id);
const status = $('status'), stats = $('stats'), note = $('note');
let page, connection, busy = false, closed = false;
function clear() { stats.hidden = true; note.hidden = true; for (const strong of stats.querySelectorAll('strong')) strong.textContent = '–'; }
function buttons() {
  $('refresh').disabled = busy || closed || !page;
}
async function run() {
  if (busy || closed || !page) return;
  busy = true; clear(); buttons();
  status.className = ''; status.textContent = '正在验证使用者并读取当前话题…';
  try {
    // POST sends the browser's exact Origin, required by the trusted U client.
    // The SDK obtains the manifest-scoped user credentials before this request.
    const data = await page.requestBackend({ path: '/api/v1/topic-stats', method: 'POST', query: { mode: 'private' }, body: {} });
    if (closed) return;
    if (data?.readMode !== 'private' || !Number.isFinite(Date.parse(data.computedAt))) throw Error('INVALID_STATS_RESULT');
    const fields = { 'human-members': 'humanMemberCount', agents: 'speakingAgentCount', messages: 'messageCount', 'human-messages': 'humanMessageCount', 'agent-messages': 'agentMessageCount' };
    for (const [id, field] of Object.entries(fields)) {
      if (!Number.isSafeInteger(data[field]) || data[field] < 0) throw Error('INVALID_STATS_RESULT');
      $(id).textContent = data[field];
    }
    status.textContent = `更新于 ${new Date(data.computedAt).toLocaleTimeString()} · 当前话题${data.unknownMessageCount ? ` · 其他类型消息 ${data.unknownMessageCount}` : ''}`;
    $('refresh').textContent = '刷新';
    stats.hidden = false; note.hidden = false;
  } catch (error) {
    if (closed) return;
    clear();
    const problem = error?.name === 'CoLinkError' && typeof error.toJSON === 'function' ? error.toJSON()
      : { message: '统计未完成。', hint: '请检查授权后重试；页面已关闭时从 CoLink 重新打开。' };
    status.className = 'error'; status.textContent = `${problem.message} ${problem.hint || ''}`;
    $('refresh').textContent = '重试';
  } finally { busy = false; buttons(); }
}
$('refresh').onclick = run;
window.addEventListener('pagehide', () => { closed = true; clear(); buttons(); page?.close(); connection?.close(); }, { once: true });
try {
  const response = await fetch('/page-config.json', { cache: 'no-store', credentials: 'omit' });
  if (!response.ok) throw Error('PAGE_CONFIG_UNAVAILABLE');
  const config = await response.json();
  // Default presentation is automatic after the handshake. No deferred
  // presentation was requested, so the App must not call a readiness method.
  connection = connectPage(config);
  const context = await connection.ready;
  if (closed) connection.close();
  else if (!context.availableMethods?.includes('host.loginWithManifest')) {
    status.className = 'error';
    status.textContent = '当前安装未启用自动授权。请更新统计应用后，从 CoLink 话题重新打开。';
  } else {
    document.documentElement.dataset.theme = context.theme === 'dark' ? 'dark' : 'light';
    connection.onThemeChange(({ theme }) => { document.documentElement.dataset.theme = theme; });
    page = await createPageClient({ connection, issuer: config.issuer });
    if (closed) page.close();
    else await run();
  }
} catch {
  if (!closed) {
    page = undefined; clear(); buttons();
    status.className = 'error'; status.textContent = '无法连接 CoLink，请从受信任的 CoLink 话题入口重新打开。';
  }
}
