import { h } from './profile.js';
import { executionAttentionView } from './execution-attention-view.js';
import { jobsBoardView } from './jobs-board-view.js';
import { pushNotificationsView } from './push-notifications-view.js';

// Inert local component examples. No request, decision or clipboard is sent.
export function mountWorkBoardGallery() {
  const inboxSlot = document.getElementById('attention-composition-example'), jobsSlot = document.getElementById('jobs-composition-example'), pushSlot = document.getElementById('push-alerts-example');
  if (!inboxSlot || !jobsSlot) return;
  const now = Date.parse('2026-11-29T12:00:00Z');
  const at = seconds => new Date(now + seconds * 1000).toISOString();
  const job = { id: 'example-job', title: 'Illustrative: improve activity reporting', project: 'Example project', state: 'open', objective: 'Keep agent activity and native decisions distinct.', currentStep: 'Waiting for the reporting test command to be reviewed.', next: 'Inspect the test result after the agent reports it.', lastSignalAt: at(-22), updatedAt: at(-22), attentionCount: 1, lineages: 1, contributors: [{ agent: 'Example Claude Code', product: 'claude-code', host: 'Example laptop', profile: 'Example profile', lastSignalAt: at(-22) }, { agent: 'Example Codex', product: 'codex', host: 'Example desktop', lastSignalAt: at(-42) }] };
  const request = { id: 'example-request', kind: 'permission', title: 'Illustrative: run the reporting tests', summary: 'Run a repository test command once.', reason: 'The native session is waiting for a decision before this command.', project: 'Example project', taskId: job.id, runtimeId: 'example-runtime', product: 'claude-code', host: 'Example laptop', profile: 'Example profile', sessionId: 'example-session', nativeRequestId: 'example-native-request', operation: { tool: 'Bash', command: 'bun test test/example.test.ts', cwd: '/example/repository', resources: ['test/example.test.ts'] }, operationDigest: 'illustrative-digest', scopeRedacted: false, status: 'pending', createdAt: at(-45), updatedAt: at(-22), expiresAt: at(600), decision: null, canDecide: true, source: 'native' };
  const checkpoint = { id: 'example-checkpoint', revision: 1, lineage: 'main', savedBy: 'Example agent', savedAt: at(-60), trigger: 'milestone', record: { objective: job.objective, next: job.next, plan: [{ id: 's1', step: 'Inspect existing reports', status: 'done' }, { id: 's2', step: 'Review the reporting tests', status: 'doing' }], decisions: [{ text: 'Native acknowledgement and work resumed are separate states.' }], constraints: ['Fixed component example. No real agent or repository.'], refs: [{ kind: 'path', path: 'docs/EXAMPLE.md' }] } };
  let state = 'ready', pendingLoad = null;
  const reported = () => ({ ...request, id: 'example-report', kind: 'blocked', product: 'hermes', title: 'Illustrative: waiting for a project decision', summary: 'This reported blocker needs the native agent session.', operation: {}, status: 'pending', expiresAt: null, operationDigest: null, canDecide: false, source: 'reported' });
  const questionItem = () => ({ ...request, id: 'example-question', kind: 'question', product: 'claude-code', title: 'Illustrative: confirm app distribution scope', summary: '1. **App distribution.** Check `shopify.app.toml` so the app can install outside your org before sending the link.', reason: '**Ask for collaborator access** rather than sending a public install link.', operation: { tool: 'Notification', cwd: '/example/commerce', arguments: { question: '1. **App distribution.** Check `shopify.app.toml` so the app can install outside your org before sending the link.', branch: 'feat/agent-store-pages', recentTools: ['Bash', 'Read'], options: ['Check distribution first', 'Request collaborator access'] } }, status: 'pending', expiresAt: null, operationDigest: null, canDecide: false, source: 'native' });
  const payload = (id = request.id) => ({
    request: id === 'example-report' ? reported() : id === 'example-question' ? questionItem() : { ...request, canDecide: request.status === 'pending' },
    runtime: id === 'example-report' ? null : { id: 'example-runtime', status: 'online', canReview: true, lastSeenAt: at(-2) },
    events: [{ id: 'example-event', type: id === 'example-report' ? 'reported' : 'requested', detail: id === 'example-report' ? 'Illustrative reported blocker received.' : 'Illustrative native request received.', at: request.createdAt, actor: 'Example adapter' }],
  });
  const list = () => ({ requests: state === 'empty' ? [] : [payload().request, questionItem(), reported()], coverage: { paired: 1, online: 1 }, serverNow: at(0) });
  const api = {
    attention: async () => { if (state === 'error') throw new Error('Illustrative refresh failure.'); if (state === 'loading') return new Promise(resolve => { pendingLoad = resolve; }); return list(); },
    attentionRequest: async id => payload(id),
    decideAttention: async (_id, body) => { request.decision = body.choice; request.steeringNote = body.steeringNote || null; request.rememberRule = Boolean(body.rememberRule && body.steeringNote); request.status = 'decision_queued'; return payload(); },
    steerExecutionRuntime: async () => ({ ok: true }),
    jobs: async () => ({ jobs: [job], more: false, serverNow: at(0) }),
    job: async () => ({ job, current: checkpoint, history: [checkpoint], requests: [payload().request], actions: [] }),
  };
  const inbox = executionAttentionView({ api, now: () => now, pollMs: 0 });
  const jobs = jobsBoardView({ api, now: () => now, pollMs: 0, allowCopy: false });
  const select = h('select', { 'aria-label': 'Attention component preview state', onchange: event => {
    state = event.target.value;
    request.status = ['decision_queued', 'acknowledged', 'started', 'expired', 'response_window_ended'].includes(state) ? state : 'pending';
    inbox.closeDetail({ notify: false });
    if (pendingLoad) { const resolve = pendingLoad; pendingLoad = null; resolve(list()); queueMicrotask(() => inbox.refresh()); }
    else inbox.refresh();
  } }, [['ready', 'Ready'], ['decision_queued', 'Decision queued'], ['acknowledged', 'Native acknowledgement'], ['started', 'Action started'], ['expired', 'Native expiry'], ['response_window_ended', 'Response window ended'], ['empty', 'Empty'], ['error', 'Error'], ['loading', 'Loading']].map(([value, text]) => h('option', { value }, text)));
  inboxSlot.append(h('label', { class: 'field' }, h('span', {}, 'Attention preview state'), select), h('p', { class: 'field-hint' }, 'Local demonstration. Review and decision buttons update only this example; no native request is approved.'), inbox.element);
  jobsSlot.append(h('p', { class: 'field-hint' }, 'Local demonstration. Saved context is illustrative. No agent is contacted.'), jobs.element);

  let pushDemo = null;
  if (pushSlot) {
    let pushState = 'ready', pushPending = null;
    const sampleDevices = () => pushState === 'active'
      ? [{ id: 'eps_example1', deviceLabel: 'Example iPhone Home Screen', createdAt: at(-3600), lastUsedAt: at(-120) }]
      : [];
    const mountPush = () => {
      pushDemo?.dispose();
      const browser = {
        env: () => pushState === 'ios_install'
          ? { state: 'ios_install_required', isIos: true, standalone: false, reason: 'On iPhone or iPad, tap Share in Safari and choose Add to Home Screen first. iOS enables lock-screen Web Push alerts inside Home Screen apps.' }
          : pushState === 'blocked'
            ? { state: 'permission_denied', isIos: false, standalone: false, reason: 'Notifications are blocked for this site in your browser settings. Allow notifications in site settings, then refresh.' }
            : { state: 'capable', isIos: false, standalone: true, permission: 'granted', reason: '' },
        deviceLabel: () => 'Example iPhone Home Screen',
        currentEndpoint: async () => pushState === 'active' ? 'https://web.push.apple.com/example' : null,
        subscribe: async () => { pushState = 'active'; return { endpoint: 'https://web.push.apple.com/example', keys: { p256dh: 'example', auth: 'example' } }; },
        unsubscribeLocal: async () => { pushState = 'ready'; return 'https://web.push.apple.com/example'; },
      };
      const pushApi = {
        attentionPush: async () => {
          if (pushState === 'error') throw new Error('Illustrative push load failure.');
          if (pushState === 'loading') return new Promise(resolve => { pushPending = resolve; });
          return { supported: true, publicKey: 'BExamplePublicKey0000000000000000000000000000000000000000000000000000000000000000000000', subscriptions: sampleDevices() };
        },
        subscribeAttentionPush: async () => ({ publicKey: 'BExample', subscription: sampleDevices()[0] }),
        unsubscribeAttentionPush: async () => { pushState = 'ready'; return { removed: true }; },
        testAttentionPush: async () => ({ sent: 1, removed: 0, failed: 0 }),
      };
      pushDemo = pushNotificationsView({ api: pushApi, browser, defaultOpen: true });
    };
    const pushSelect = h('select', { 'aria-label': 'Push alerts component preview state', onchange: event => {
      pushState = event.target.value;
      if (pushPending) { const resolve = pushPending; pushPending = null; resolve({ supported: true, publicKey: 'BExample', subscriptions: [] }); }
      mountPush();
      pushHost.replaceChildren(pushDemo.element);
    } }, [['ready', 'Ready to enable'], ['active', 'Active on this device'], ['ios_install', 'iPhone Home Screen guidance'], ['blocked', 'Permission blocked'], ['loading', 'Loading'], ['error', 'Error']].map(([value, text]) => h('option', { value }, text)));
    const pushHost = h('div', {});
    mountPush();
    pushHost.append(pushDemo.element);
    pushSlot.append(h('label', { class: 'field' }, h('span', {}, 'Push alerts preview state'), pushSelect), h('p', { class: 'field-hint' }, 'Local demonstration. No browser notification permission is requested.'), pushHost);
  }
  window.addEventListener('pagehide', () => { inbox.dispose(); jobs.dispose(); pushDemo?.dispose(); }, { once: true });
}
