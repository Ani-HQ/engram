import {
  pill,
  identityMark,
  liveSignal,
  markStack,
  slidingIndicator,
  swapContent,
  conflictChoiceCard,
  policyTogglePreview,
  prefersReducedMotion,
} from './design-system.js';
import { icon } from './icons.js';
import { agentVisual, visualIcon } from './tooling.js';

const triedSteps = new Set();
const ALL_STEP_KEYS = ['step1', 'step2', 'step3', 'step4'];

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function lucideSpan(name) {
  const s = el('span', 'ds-icon');
  s.dataset.icon = name;
  s.setAttribute('aria-hidden', 'true');
  return s;
}

function agentMark(product, { size = 'sm', presence = '', label = '' } = {}) {
  const px = size === 'md' ? 18 : 15;
  return identityMark(visualIcon(agentVisual(product, { harness: product }), { size: px }), { size, presence, label });
}

function markStepTried(stepKey) {
  if (triedSteps.has(stepKey)) return;
  triedSteps.add(stepKey);
  const jump = document.querySelector(`[data-jump="${stepKey}"]`);
  if (jump) jump.dataset.done = 'true';
  const badge = document.querySelector(`[data-step-badge="${stepKey}"]`);
  if (badge && !badge.textContent.includes('✓')) {
    swapContent(badge, `${badge.textContent} · ✓`);
  }
  const progressText = document.getElementById('guide-progress-text');
  if (progressText) {
    const count = ALL_STEP_KEYS.filter(k => triedSteps.has(k)).length;
    swapContent(
      progressText,
      count === ALL_STEP_KEYS.length
        ? '4 of 4 screens tried ✓'
        : `${count} of 4 screens tried`
    );
  }
}

// ── Scroll-spy highlight for sticky jump pills ────────────────────────────────
{
  const sectionMap = [
    ['mental-model', 'overview'],
    ['step-connect', 'step1'],
    ['step-remote', 'step2'],
    ['step-spheres', 'step3'],
    ['step-handoff', 'step4'],
    ['quick-start', 'quickstart'],
    ['under-the-hood', 'underhood'],
    ['benchmarks', 'benchmarks'],
  ];
  if (typeof IntersectionObserver === 'function') {
    const jumps = new Map(
      sectionMap.map(([, key]) => [key, document.querySelector(`[data-jump="${key}"]`)])
    );
    const io = new IntersectionObserver(
      entries => {
        const visible = entries
          .filter(e => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const found = sectionMap.find(([id]) => id === visible.target.id);
        if (!found) return;
        for (const [k, node] of jumps) {
          if (!node) continue;
          if (k === found[1]) node.dataset.current = 'true';
          else delete node.dataset.current;
        }
      },
      { rootMargin: '-22% 0px -58% 0px', threshold: [0, 0.25, 0.6] }
    );
    for (const [id] of sectionMap) {
      const sec = document.getElementById(id);
      if (sec) io.observe(sec);
    }
  }
}

// ── Quick-start copy buttons ──────────────────────────────────────────────────
for (const btn of document.querySelectorAll('[data-quick-copy]')) {
  btn.addEventListener('click', async () => {
    const text = btn.getAttribute('data-quick-copy') || '';
    const labelSpan = btn.querySelector('span:last-child');
    try {
      await navigator.clipboard.writeText(text);
      btn.dataset.copied = 'true';
      if (labelSpan) labelSpan.textContent = 'Copied';
    } catch {
      if (labelSpan) labelSpan.textContent = 'Press ⌘C';
    }
    setTimeout(() => {
      delete btn.dataset.copied;
      if (labelSpan) labelSpan.textContent = 'Copy';
    }, 1500);
  });
}

// ── 0. Interactive 15-Second Mental Model Cockpit ─────────────────────────────
{
  const host = document.getElementById('stage-mental-model');
  if (host) {
    const scenarios = [
      {
        id: 'save',
        button: '1. Save & lock compartments',
        activeAgent: 'claude-code',
        beamLabel: 'remember · project:"billing"',
        beamState: 'active',
        pillLabel: 'Filed & Observed',
        pillTone: 'accent',
        caption: 'Claude Code files into projects/billing/retries while your Sphere rule keeps personal notes off-limits to Business ChatGPT.',
        drawers: [
          ['projects/billing/retries', 'folder', 'highlight', 'In scope', 'Saved [Observed]: “Background retries key on a stable request_id header.”'],
          ['personal/taxes-2026', 'lock', 'blocked', 'Locked', 'Plain-English rule: Business ChatGPT & team agents cannot read sphere [personal].'],
          ['Attention · Remote Control', 'bell', 'idle', 'Paired (5)', 'Standing by across Mac menu bar + iPhone Home Screen Web Push.'],
        ],
      },
      {
        id: 'remote',
        button: '2. Phone approve & steer',
        activeAgent: 'codex',
        beamLabel: 'Web Push · SHA-256 digest',
        beamState: 'quarantine',
        pillLabel: 'Approved from iPhone',
        pillTone: 'warning',
        caption: 'Codex pauses on a database migration in Warp; an encrypted Web Push alert lets you steer or approve once from your lock screen.',
        drawers: [
          ['Attention · Remote Control', 'bell', 'highlight', 'Digest verified', 'Codex paused on psql migration → Approved once + steering rule saved from iPhone Home Screen.'],
          ['projects/billing/conventions', 'folder', 'highlight', 'Rule saved', 'Saved steering convention: “Always run --dry-run row check before applying migrations.”'],
          ['clients/acme/sla', 'shield-check', 'excluded', 'Isolated', 'Unrelated client compartment untouched during billing session.'],
        ],
      },
      {
        id: 'recall',
        button: '3. Zero-bleed recall',
        activeAgent: 'antigravity',
        beamLabel: 'Turn-1 brief · 4.8 ms',
        beamState: 'active',
        pillLabel: 'Clients excluded',
        pillTone: 'success',
        caption: 'Antigravity recalls billing conventions instantly while unrelated client drawers stay excluded automatically (zero client creep).',
        drawers: [
          ['projects/billing/retries', 'folder', 'highlight', 'Returned', 'Recalled [project:billing]: “Retries key on request_id; run --dry-run before migrations.”'],
          ['clients/acme/sla', 'shield-check', 'excluded', 'Excluded', 'Anti-client-creep filter: clients/* omitted automatically on project queries.'],
          ['personal/taxes-2026', 'lock', 'excluded', 'Excluded', 'Private personal compartment never enters coding or client context.'],
        ],
      },
      {
        id: 'handoff',
        button: '4. 1-click live handoff',
        activeAgent: 'cursor',
        beamLabel: 'cursor:// zero-paste prefill',
        beamState: 'active',
        pillLabel: 'Baton passed → Cursor',
        pillTone: 'success',
        caption: 'Clicking Hand off in the Mac menu bar gracefully drains a final checkpoint and opens Cursor in ~/repos/billing prefilled.',
        drawers: [
          ['Workboard · task_8f31c2', 'workflow', 'highlight', 'Checkpoint r4', 'Branch feat/retries (7a2c91e) + 2 modified files handed off cleanly to Cursor.'],
          ['projects/billing/retries', 'folder', 'highlight', 'Preloaded', 'Cursor receives exact task objective, recent decisions, and next step without ⌘V.'],
          ['personal/taxes-2026', 'lock', 'excluded', 'Isolated', 'Personal compartment remains locked across every handoff.'],
        ],
      },
    ];

    let activeId = 'save';

    const render = () => {
      const current = scenarios.find(s => s.id === activeId) || scenarios[0];
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('layers'), 'Click any moment to trace how Engram coordinates your agents');
      bar.append(title, pill(current.pillLabel, { tone: current.pillTone }));

      const body = el('div', 'ds-stage-body');
      const presets = el('div', 'ds-preset-row');
      presets.setAttribute('role', 'group');
      presets.setAttribute('aria-label', 'Architecture scenarios');
      for (const sc of scenarios) {
        const chip = el('button', 'ds-preset-chip', sc.button);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(sc.id === activeId));
        chip.addEventListener('click', () => {
          activeId = sc.id;
          const jump = document.querySelector('[data-jump="overview"]');
          if (jump) jump.dataset.done = 'true';
          render();
        });
        presets.append(chip);
      }

      const grid = el('div', 'ds-conduit-grid');
      const agentList = el('ul', 'ds-replica-list');
      for (const [prod, label, role] of [
        ['claude-code', 'Claude Code', 'Terminal · Keychain + hooks'],
        ['codex', 'Codex', 'Warp · Remote approvals paired'],
        ['antigravity', 'Antigravity', 'IDE · Live workspace discovered'],
        ['cursor', 'Cursor', 'IDE · cursor:// handoff ready'],
      ]) {
        const isCurrent = prod === current.activeAgent;
        const li = el('li', 'ds-replica-row');
        li.dataset.connected = String(isCurrent);
        const main = el('div', 'ds-replica-row-main');
        main.append(agentMark(prod, { size: 'sm', presence: isCurrent ? 'working' : 'recent' }));
        const copy = el('div', 'ds-replica-row-copy');
        copy.append(el('strong', '', label), el('span', '', role));
        main.append(copy);
        if (isCurrent) li.append(main, pill('Active', { tone: 'accent' }));
        else li.append(main);
        agentList.append(li);
      }

      const beam = el('div', 'ds-conduit-beam');
      beam.dataset.flow = current.beamState === 'quarantine' ? 'active' : current.beamState;
      beam.append(el('span', '', current.beamLabel), el('div', 'ds-conduit-track'));

      const cabinet = el('div', 'ds-cabinet');
      for (const [pathLabel, iconName, state, tagText, note] of current.drawers) {
        const drawer = el('div', 'ds-drawer');
        if (state === 'highlight') drawer.dataset.highlight = 'true';
        else if (state === 'blocked') drawer.dataset.blocked = 'true';
        else if (state === 'excluded') drawer.dataset.excluded = 'true';
        const head = el('div', 'ds-drawer-head');
        const pathSpan = el('span', 'ds-drawer-path');
        pathSpan.append(lucideSpan(iconName), pathLabel);
        const tone = state === 'highlight' ? 'success' : state === 'blocked' ? 'danger' : 'neutral';
        head.append(pathSpan, pill(tagText, { tone }));
        drawer.append(head, el('p', 'ds-drawer-body', note));
        cabinet.append(drawer);
      }

      grid.append(agentList, beam, cabinet);
      body.append(presets, grid);

      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', current.caption), el('span', '', 'Illustrative simulation'));
      host.replaceChildren(bar, body, foot);
    };
    render();
  }
}

// ── Step 1: Connect, Live Agents & Inline Steering ────────────────────────────
{
  const switcher = document.getElementById('guide-path-switcher');
  const stage1 = document.getElementById('stage-step-1');
  const timeLabel = document.getElementById('step1-time-label');
  const leadCopy = document.getElementById('step1-lead-copy');
  const scanChips = document.getElementById('step1-scan-chips');

  let currentPath = 'mac';
  let macView = 'live'; // 'live' | 'onboarding'
  let onboardingPhase = 'unlinked'; // 'unlinked' | 'code'
  let shouldAnimatePopover = true;
  const connectedAgents = new Set(['antigravity', 'claude-code', 'codex', 'cursor']);
  let expandedSteerId = 'codex';
  const steerDrafts = {
    antigravity: 'Put shared CSS in design-system.css first',
    codex: 'Key retries on request_id & run pg tests',
    'claude-code': 'Check webhook signatures before rotating',
  };
  let saveSteerToMemory = true;
  const sentSteers = {};

  let cliRunning = false;
  let cliLines = [];

  if (switcher) slidingIndicator(switcher, { key: 'guide-setup-path' });

  function renderChipItems(items) {
    if (!scanChips) return;
    scanChips.replaceChildren(
      ...items.map(([ic, label]) => {
        const li = el('li', 'ds-scan-chip');
        li.append(lucideSpan(ic), label);
        return li;
      })
    );
  }

  function updateStep1Copy() {
    if (!timeLabel || !leadCopy) return;
    if (currentPath === 'mac') {
      swapContent(timeLabel, '~1 minute · macOS 14+ (.dmg)');
      swapContent(
        leadCopy,
        'Open the signed Mac menu bar app to scan installed agents, connect them in one click with macOS Keychain credentials, and steer running sessions across Antigravity, Codex, and Claude Code right from the bar.'
      );
      renderChipItems([
        ['key-round', 'Keychain vault (no plaintext tokens)'],
        ['activity', 'Live OS & IDE session discovery'],
        ['zap', 'Sub-5ms hooks + inline Steer'],
      ]);
    } else if (currentPath === 'cli') {
      swapContent(timeLabel, '~2 minutes · macOS, Linux & WSL');
      swapContent(
        leadCopy,
        'On Linux, WSL, or headless devboxes, run one command. Guided setup discovers installed MCP clients, verifies your workspace, pairs remote approvals, and syncs managed SKILL.md taxonomy instructions.'
      );
      renderChipItems([
        ['terminal', 'npx -y @ani-hq/engram-mcp@latest'],
        ['shield-check', 'Preserves existing MCP servers'],
        ['book-open', 'Auto-syncs managed SKILL.md'],
      ]);
    } else {
      swapContent(timeLabel, '~5 minutes · Docker Compose (MIT)');
      swapContent(
        leadCopy,
        'Self-host the complete stack — MCP gateway, Rust bi-temporal graph engine, PostgreSQL 16 + pgvector, Spheres, Workboard, and Web Push — on your own machine or private VPC under MIT.'
      );
      renderChipItems([
        ['database', 'PostgreSQL 16 + pgvector + Rust FFI'],
        ['lock', 'Your own infra, TLS & backups'],
        ['plug-zap', 'Works with Mac app & CLI (--host)'],
      ]);
    }
  }

  async function runCliSimulation(cmdKind) {
    if (cliRunning) return;
    cliRunning = true;
    markStepTried('step1');
    const sequence =
      cmdKind === 'docker'
        ? [
            '$ docker compose up --build -d',
            '✓ engram-postgres-1   Healthy (pgvector/pgvector:pg16)',
            '✓ engram-gateway-1    Listening on http://localhost:8080 (Rust FFI active)',
            '$ npx @ani-hq/engram-mcp setup --host http://localhost:8080',
            '✓ Linked workspace "Local Studio" · Wired 4 agents + paired execution runtimes',
          ]
        : [
            '$ npx -y @ani-hq/engram-mcp@latest',
            '→ Discovered Claude Code, Codex, Cursor, Antigravity on this machine',
            '→ Browser code ENGR-4829 verified for workspace "Acme Studio"',
            '✓ Wired MCP + engram-hook + paired remote approval credentials (epr_*)',
            '✓ Ready — open any project and your Turn-1 brief loads automatically',
          ];
    cliLines = [];
    renderStep1();
    const instant = prefersReducedMotion(stage1);
    for (const line of sequence) {
      if (!instant) await new Promise(r => setTimeout(r, 220));
      cliLines.push(line);
      renderStep1();
    }
    cliRunning = false;
    renderStep1();
  }

  function renderStep1() {
    if (!stage1) return;
    const bar = el('div', 'ds-stage-bar');
    const title = el('span', 'ds-stage-title');

    if (currentPath === 'mac') {
      title.append(lucideSpan('plug-zap'), 'Engram.app · macOS Menu Bar Companion');
      const barActions = el('div', 'ds-stage-actions');
      const flowToggle = el(
        'button',
        'ds-button small',
        macView === 'live' ? 'Preview 1-click sign-in' : 'Back to live menu bar'
      );
      flowToggle.type = 'button';
      flowToggle.addEventListener('click', () => {
        macView = macView === 'live' ? 'onboarding' : 'live';
        onboardingPhase = 'unlinked';
        shouldAnimatePopover = true;
        markStepTried('step1');
        renderStep1();
      });
      barActions.append(flowToggle);
      bar.append(title, barActions);

      const body = el('div', 'ds-stage-body');
      const shell = el('div', 'ds-menubar-shell');

      const strip = el('div', 'ds-menubar-strip');
      const menus = el('div', 'ds-menubar-menus');
      menus.append(el('strong', '', 'Warp'), el('span', '', 'File'), el('span', '', 'Shell'), el('span', '', 'Window'));
      const tray = el('div', 'ds-menubar-tray');
      const triggerPill = el('span', 'ds-menubar-trigger-pill');
      triggerPill.append(
        lucideSpan('activity'),
        macView === 'live' ? 'Engram · 3 live' : 'Engram'
      );
      tray.append(triggerPill, el('span', '', 'Tue 9:42 AM'));
      strip.append(menus, tray);

      const pop = el('div', 'ds-menubar-popover');
      if (shouldAnimatePopover) {
        pop.dataset.enter = 'true';
        shouldAnimatePopover = false;
      }

      const head = el('div', 'ds-menubar-head');
      const brand = el('div', 'ds-menubar-brand');
      const logoImg = el('img');
      logoImg.src = '/brand/engram-mark.svg';
      logoImg.alt = '';
      logoImg.width = 26;
      logoImg.height = 26;
      const brandCopy = el('div');
      const isOnline = macView === 'live';
      brandCopy.append(
        el('strong', '', 'Engram'),
        el('span', '', isOnline ? 'Acme Studio · Live' : 'Local daemon ready · Unlinked')
      );
      brand.append(logoImg, brandCopy);

      const liveTag = el('span', 'ds-live-tag');
      const dot = el('span', 'ds-live-dot');
      dot.dataset.active = String(isOnline);
      liveTag.append(dot, el('span', '', isOnline ? 'Online' : 'Sign in'));
      head.append(brand, liveTag);
      pop.append(head);

      if (macView === 'onboarding') {
        if (onboardingPhase === 'unlinked') {
          const card = el('div', 'ds-drawer');
          card.append(
            el('strong', '', 'Connect this Mac in 20 seconds'),
            el(
              'p',
              'ds-drawer-body',
              'Scans installed coding agents, stores root & runtime credentials in macOS Keychain, and pairs remote approvals automatically.'
            )
          );
          const btn = el('button', 'ds-button primary', 'Sign in & Connect Mac');
          btn.type = 'button';
          btn.addEventListener('click', () => {
            onboardingPhase = 'code';
            markStepTried('step1');
            renderStep1();
          });
          pop.append(card, btn);
        } else {
          const codeBox = el('div', 'ds-confirm-code');
          codeBox.append(
            el('p', 'ds-confirm-code-label', 'Confirm this one-time device code in your browser'),
            el('span', 'ds-confirm-code-value', 'ENGR-4829')
          );
          const btn = el('button', 'ds-button primary', 'Approve & auto-connect 4 agents');
          btn.type = 'button';
          btn.addEventListener('click', () => {
            macView = 'live';
            for (const id of ['antigravity', 'claude-code', 'codex', 'cursor']) connectedAgents.add(id);
            markStepTried('step1');
            renderStep1();
          });
          pop.append(codeBox, btn);
        }
      } else {
        // LIVE AGENTS (3)
        const liveSessions = [
          { id: 'antigravity', label: 'Antigravity', meta: '· engram · Running', target: 'MCP proxy next call' },
          { id: 'codex', label: 'Codex', meta: '· billing · Bash', target: 'codex queue thread 01a2…' },
          { id: 'claude-code', label: 'Claude Code', meta: '· inference', target: 'engram-hook next turn' },
        ];
        const liveKicker = el('div', 'ds-menubar-kicker');
        liveKicker.append(el('span', '', `LIVE AGENTS (${liveSessions.length})`), pill('Auto-detected', { tone: 'accent' }));
        pop.append(liveKicker);

        const liveStack = el('div', 'ds-replica-list');
        for (const sess of liveSessions) {
          const isOpen = expandedSteerId === sess.id;
          const card = el('div', 'ds-live-agent-card');
          card.dataset.expanded = String(isOpen);

          const top = el('div', 'ds-live-agent-top');
          const left = el('div', 'ds-live-agent-id');
          left.append(
            agentMark(sess.id, { size: 'sm', presence: 'working', label: `${sess.label} (live)` }),
            el('strong', '', sess.label),
            el('span', 'ds-live-agent-meta', sess.meta),
            liveSignal('Live', { active: true, compact: true })
          );

          const steerBtn = el('button', isOpen ? 'ds-button primary small' : 'ds-button small', isOpen ? 'Hide' : sentSteers[sess.id] ? 'Steered ✓' : 'Steer');
          steerBtn.type = 'button';
          steerBtn.addEventListener('click', () => {
            expandedSteerId = isOpen ? null : sess.id;
            markStepTried('step1');
            renderStep1();
          });
          top.append(left, steerBtn);
          card.append(top);

          if (sentSteers[sess.id] && !isOpen) {
            card.append(el('p', 'ds-drawer-body', sentSteers[sess.id]));
          }

          if (isOpen) {
            const drawer = el('form', 'ds-steer-drawer');
            const inputRow = el('div', 'ds-steer-input-row');
            const inp = el('input');
            inp.type = 'text';
            inp.value = steerDrafts[sess.id] || '';
            inp.placeholder = `Steer ${sess.label}…`;
            inp.setAttribute('aria-label', `Steering instruction for ${sess.label}`);
            inp.addEventListener('input', e => {
              steerDrafts[sess.id] = e.target.value;
            });
            const sendBtn = el('button', 'ds-button primary small', 'Send');
            sendBtn.type = 'submit';
            inputRow.append(inp, sendBtn);

            const ruleRow = el('label', 'ds-switch-inline');
            const sw = el('input', 'ds-switch');
            sw.type = 'checkbox';
            sw.checked = saveSteerToMemory;
            sw.addEventListener('change', () => {
              saveSteerToMemory = sw.checked;
            });
            ruleRow.append(sw, el('span', '', 'Save steering rule to project memory'));

            drawer.addEventListener('submit', e => {
              e.preventDefault();
              const clean = (steerDrafts[sess.id] || '').trim() || 'Run tests before pushing';
              sentSteers[sess.id] = `Queued (${sess.target}): “${clean}”${saveSteerToMemory ? ' · Saved to memory' : ''}`;
              expandedSteerId = null;
              markStepTried('step1');
              renderStep1();
            });
            drawer.append(inputRow, ruleRow);
            card.append(drawer);
          }
          liveStack.append(card);
        }
        pop.append(liveStack);

        // ON THIS MAC (4/4 active)
        const macKicker = el('div', 'ds-menubar-kicker');
        macKicker.append(
          el('span', '', 'ON THIS MAC'),
          el('span', '', `${connectedAgents.size}/4 active`)
        );
        pop.append(macKicker);

        const list = el('ul', 'ds-replica-list');
        for (const [id, name, detail] of [
          ['antigravity', 'Antigravity', 'Read & write · All spheres · IDE live sync'],
          ['claude-code', 'Claude Code', 'Read & write · Work, Projects · Remote paired'],
          ['codex', 'Codex', 'Read & write · Work, Projects · Remote paired'],
          ['cursor', 'Cursor', 'Read & write · Work, Acme · cursor:// handoff'],
        ]) {
          const isOn = connectedAgents.has(id);
          const row = el('li', 'ds-replica-row');
          row.dataset.connected = String(isOn);
          const main = el('div', 'ds-replica-row-main');
          main.append(agentMark(id, { size: 'sm', presence: isOn ? 'recent' : 'quiet' }));
          const copy = el('div', 'ds-replica-row-copy');
          copy.append(el('strong', '', name), el('span', '', isOn ? detail : 'Detected on this Mac · Click to connect'));
          main.append(copy);
          const toggleBtn = el('button', isOn ? 'ds-button small' : 'ds-button primary small', isOn ? 'Permissions ✓' : 'Connect');
          toggleBtn.type = 'button';
          toggleBtn.addEventListener('click', () => {
            if (isOn) connectedAgents.delete(id);
            else connectedAgents.add(id);
            markStepTried('step1');
            renderStep1();
          });
          row.append(main, toggleBtn);
          list.append(row);
        }
        pop.append(list);
      }

      shell.append(strip, pop);
      body.append(shell);
      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el('span', '', 'Tokens stay encrypted in macOS Keychain — never written in plaintext to ~/.claude.json or ~/.codex/config.toml.'),
        pill('Keychain + epr_* paired', { tone: 'neutral' })
      );
      stage1.replaceChildren(bar, body, foot);
    } else {
      const cmd =
        currentPath === 'docker'
          ? 'docker compose up --build -d'
          : 'npx -y @ani-hq/engram-mcp@latest';
      title.append(
        lucideSpan('terminal'),
        currentPath === 'docker' ? 'Self-hosted Docker Compose' : 'Guided one-command CLI'
      );
      const actions = el('div', 'ds-stage-actions');
      const runBtn = el('button', 'ds-button primary small', cliRunning ? 'Running…' : 'Run preview');
      runBtn.type = 'button';
      runBtn.disabled = cliRunning;
      runBtn.addEventListener('click', () => runCliSimulation(currentPath));

      const copyBtn = el('button', 'ds-copy');
      copyBtn.type = 'button';
      const copyLabel = el('span', '', 'Copy');
      copyBtn.append(lucideSpan('copy'), copyLabel);
      copyBtn.addEventListener('click', async () => {
        markStepTried('step1');
        try {
          await navigator.clipboard.writeText(cmd);
          copyBtn.dataset.copied = 'true';
          copyLabel.textContent = 'Copied';
        } catch {
          copyLabel.textContent = 'Press ⌘C';
        }
        setTimeout(() => {
          delete copyBtn.dataset.copied;
          copyLabel.textContent = 'Copy';
        }, 1500);
      });
      actions.append(copyBtn, runBtn);
      bar.append(title, actions);

      const body = el('div', 'ds-stage-body');
      const win = el('div', 'ds-window');
      const wbar = el('div', 'ds-window-bar');
      const dots = el('span', 'ds-window-dots');
      dots.setAttribute('aria-hidden', 'true');
      dots.append(el('span'), el('span'), el('span'));
      wbar.append(dots, el('span', 'ds-window-title', 'zsh — ~/repos/billing'));
      const pre = el('pre', 'ds-window-body');
      const linesToRender = cliLines.length
        ? cliLines
        : [
            `# ${currentPath === 'docker' ? 'Boot PostgreSQL 16 + Rust engine + Gateway locally' : 'Discover & connect every installed coding agent in one command'}`,
            `$ ${cmd}`,
          ];
      linesToRender.forEach((ln, idx) => {
        const span = el(
          'span',
          ln.startsWith('✓')
            ? 'ds-term-ok'
            : ln.startsWith('#') || ln.startsWith('→')
              ? 'ds-term-muted'
              : ''
        );
        span.textContent = (idx > 0 ? '\n' : '') + ln;
        pre.append(span);
      });
      win.append(wbar, pre);
      body.append(win);

      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', 'Click "Run preview" to see what gets configured, or "Copy" to run it in your terminal.'));
      stage1.replaceChildren(bar, body, foot);
    }
  }

  if (switcher) {
    for (const btn of switcher.querySelectorAll('[data-path]')) {
      btn.addEventListener('click', () => {
        currentPath = btn.dataset.path;
        cliLines = [];
        shouldAnimatePopover = true;
        for (const b of switcher.querySelectorAll('[data-path]')) {
          b.setAttribute('aria-pressed', String(b === btn));
        }
        markStepTried('step1');
        updateStep1Copy();
        renderStep1();
      });
    }
  }
  updateStep1Copy();
  renderStep1();
}

// ── Step 2: Dual-Device Remote Control, Steering & Phone Web Push ─────────────
{
  const host = document.getElementById('stage-step-2');
  if (host) {
    const prompts = [
      {
        id: 'migration',
        chip: '1. DB migration (Codex)',
        product: 'codex',
        agentLabel: 'Codex',
        hostName: 'MacBook-Pro',
        project: 'billing',
        windowTitle: 'Warp · ~/repos/billing',
        history: [
          '› Apply the request_id idempotency index to staging Postgres.',
          '  ✓ Built migrations/004_retry_key.sql · 14 unit tests pass',
        ],
        command: 'psql "$STAGING_DB_URL" -v ON_ERROR_STOP=1 -f migrations/004_retry_key.sql',
        reason: 'Apply idempotency index CONCURRENTLY on staging billing_jobs table.',
        digest: '8f31c2a9…d41e',
        sampleSteer: 'Run --dry-run EXPLAIN row check first',
        redacted: false,
      },
      {
        id: 'deploy',
        chip: '2. Release push (Claude Code)',
        product: 'claude-code',
        agentLabel: 'Claude Code',
        hostName: 'MacBook-Pro',
        project: 'inference',
        windowTitle: 'Ghostty · ~/repos/inference',
        history: [
          '› Tag v1.4.2 and push release branch to origin.',
          '  ✓ Typecheck & e2e smoke suite passed (55/55)',
        ],
        command: 'git push origin feat/retry-middleware --tags',
        reason: 'Push verified branch and release tag to remote repository.',
        digest: 'c419b07e…92f0',
        sampleSteer: 'Push branch without --tags so CI runs',
        redacted: false,
      },
      {
        id: 'secret',
        chip: '3. Secret-bearing command (Redacted)',
        product: 'cursor',
        agentLabel: 'Cursor',
        hostName: 'MacBook-Pro',
        project: 'billing',
        windowTitle: 'Cursor · ~/repos/billing',
        history: [
          '› Verify Stripe live webhook signing secret against endpoint.',
        ],
        command: 'curl -H "Authorization: Bearer sk_live_[REDACTED]" https://api.stripe.com/v1/webhook_endpoints',
        reason: 'Command contains a live secret token — redacted before leaving your Mac.',
        digest: 'redacted-local-only',
        sampleSteer: '',
        redacted: true,
      },
    ];

    let activePromptId = 'migration';
    let surface = 'phone'; // 'phone' | 'menubar'
    let verdict = 'pending'; // 'pending' | 'approved' | 'steered'
    let steerNote = prompts[0].sampleSteer;
    let rememberSteer = true;

    const renderStep2 = () => {
      const p = prompts.find(x => x.id === activePromptId) || prompts[0];
      const effectiveVerdict = p.redacted ? 'redacted' : verdict;

      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('bell'), 'First-Answer-Wins Relay · Terminal ↔ Phone PWA / Menu Bar');

      const surfaceSeg = el('div', 'ds-segmented');
      surfaceSeg.setAttribute('role', 'group');
      surfaceSeg.setAttribute('aria-label', 'Remote control surface');
      for (const [val, lbl] of [
        ['phone', 'iPhone Home Screen'],
        ['menubar', 'Mac Menu Bar'],
      ]) {
        const b = el('button', 'small', lbl);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(surface === val));
        b.addEventListener('click', () => {
          surface = val;
          markStepTried('step2');
          renderStep2();
        });
        surfaceSeg.append(b);
      }
      slidingIndicator(surfaceSeg, { key: 'step2-surface' });
      bar.append(title, surfaceSeg);

      const body = el('div', 'ds-stage-body');

      // Scenario chips
      const presetRow = el('div', 'ds-preset-row');
      for (const item of prompts) {
        const chip = el('button', 'ds-preset-chip', item.chip);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(item.id === activePromptId));
        chip.addEventListener('click', () => {
          activePromptId = item.id;
          verdict = 'pending';
          steerNote = item.sampleSteer;
          markStepTried('step2');
          renderStep2();
        });
        presetRow.append(chip);
      }
      body.append(presetRow);

      const dual = el('div', 'ds-dual-stage');

      // Left: Live Agent Terminal Window
      const win = el('div', 'ds-window');
      const wbar = el('div', 'ds-window-bar');
      const dots = el('span', 'ds-window-dots');
      dots.setAttribute('aria-hidden', 'true');
      dots.append(el('span'), el('span'), el('span'));
      const statusTone =
        effectiveVerdict === 'approved'
          ? 'success'
          : effectiveVerdict === 'steered'
            ? 'accent'
            : effectiveVerdict === 'redacted'
              ? 'danger'
              : 'warning';
      const statusWord =
        effectiveVerdict === 'approved'
          ? 'Resumed ✓'
          : effectiveVerdict === 'steered'
            ? 'Steered ↺'
            : effectiveVerdict === 'redacted'
              ? 'Local only'
              : 'Paused';
      wbar.append(dots, el('span', 'ds-window-title', p.windowTitle), pill(statusWord, { tone: statusTone }));

      const wbody = el('div', 'ds-window-body');
      const linesBox = el('div', 'ds-term-lines');
      for (const ln of p.history) {
        linesBox.append(
          el('p', `ds-term-line ${ln.trim().startsWith('✓') ? 'ds-term-ok' : 'ds-term-muted'}`, ln)
        );
      }

      const gate = el('div', 'ds-term-gate');
      gate.dataset.verdict = effectiveVerdict;
      const gateHead = el('div', 'ds-term-gate-title');
      gateHead.append(
        el(
          'span',
          '',
          effectiveVerdict === 'approved'
            ? `Approved via ${surface === 'phone' ? 'iPhone Home Screen' : 'Mac Menu Bar'}`
            : effectiveVerdict === 'steered'
              ? `Denied & steered via ${surface === 'phone' ? 'iPhone Home Screen' : 'Mac Menu Bar'}`
              : effectiveVerdict === 'redacted'
                ? 'Secret detected · Blocked from cloud relay'
                : `${p.agentLabel} · Would you like to run this command?`
        ),
        el('span', 'ds-term-muted', p.redacted ? 'Redacted' : `SHA-256 ${p.digest}`)
      );
      const gateCmd = el('code', 'ds-term-cmd', p.command);
      gate.append(gateHead, gateCmd);

      if (effectiveVerdict === 'approved') {
        gate.append(
          el(
            'p',
            'ds-term-line ds-term-ok',
            `✓ Digest ${p.digest} matched · Executed command cleanly (18 ms relay).`
          )
        );
      } else if (effectiveVerdict === 'steered') {
        gate.append(
          el(
            'p',
            'ds-term-line ds-term-ok',
            `↺ Agent received steering note: “${steerNote || 'Adjust approach'}”${rememberSteer ? ` · Saved to projects/${p.project}/conventions` : ''}`
          )
        );
      } else if (effectiveVerdict === 'redacted') {
        gate.append(
          el(
            'p',
            'ds-term-line ds-term-muted',
            'engram-hook scrubbed sk_live_* before relay. Review directly in this terminal window.'
          )
        );
      } else {
        gate.append(
          el(
            'p',
            'ds-term-line ds-term-muted',
            'Waiting for y/n here, Mac menu bar (<10 ms), or phone Web Push…'
          )
        );
      }

      wbody.append(linesBox, gate);
      win.append(wbar, wbody);

      // Right: Phone Lock-Screen PWA Push OR Mac Menu Bar Card
      const surfaceLabel = surface === 'phone' ? 'iPhone Home Screen' : 'Mac Menu Bar';
      const rightPane =
        surface === 'phone' ? el('div', 'ds-phone-shell') : el('div', 'ds-menubar-popover');

      if (surface === 'phone') {
        const sb = el('div', 'ds-phone-statusbar');
        const island = el('span', 'ds-phone-island');
        island.setAttribute('aria-hidden', 'true');
        sb.append(el('span', '', '9:42'), island, el('span', 'ds-phone-status-icons', 'Web Push · AES-128-GCM'));

        const pushBanner = el('div', 'ds-phone-push');
        if (effectiveVerdict !== 'pending') pushBanner.dataset.muted = 'true';
        const pIcon = el('span', 'ds-phone-push-icon');
        const pImg = el('img');
        pImg.src = '/brand/engram-mark.svg';
        pImg.alt = '';
        pImg.width = 16;
        pImg.height = 16;
        pIcon.append(pImg);
        const pCopy = el('div', 'ds-phone-push-copy');
        const pHead = el('div', 'ds-phone-push-head');
        pHead.append(
          el('strong', '', `Engram · ${p.agentLabel} (${p.project})`),
          el('span', '', effectiveVerdict === 'pending' ? 'now' : 'resolved')
        );
        pCopy.append(
          pHead,
          el(
            'span',
            'ds-phone-push-body',
            p.redacted
              ? 'Scope redacted locally (contains credentials). Open terminal on MacBook-Pro.'
              : `Permission needed on ${p.hostName}: ${p.reason}`
          )
        );
        pushBanner.append(pIcon, pCopy);
        rightPane.append(sb, pushBanner);
      } else {
        const mHead = el('div', 'ds-menubar-kicker');
        mHead.append(el('span', '', 'REMOTE CONTROL · NEEDS APPROVAL'), pill('88s', { tone: 'warning' }));
        rightPane.append(mHead);
      }

      const decisionCard = el('div', 'ds-phone-card');
      const cardHead = el('div', 'ds-phone-card-head');
      const agentInfo = el('span', 'ds-phone-card-agent');
      agentInfo.append(
        agentMark(p.product, { size: 'sm', presence: 'working' }),
        `${p.agentLabel} · ${p.project}`
      );
      cardHead.append(
        agentInfo,
        pill(
          p.redacted
            ? 'Redacted scope'
            : effectiveVerdict === 'approved'
              ? 'Approved once ✓'
              : effectiveVerdict === 'steered'
                ? 'Steered ✓'
                : 'Expires in 88s',
          { tone: statusTone }
        )
      );

      const cmdPreview = el('code', 'ds-term-cmd', p.command);
      const digestRow = el('div', 'ds-phone-digest');
      digestRow.append(
        el('span', '', `Host: ${p.hostName}`),
        el('span', '', p.redacted ? 'Remote approval disabled' : `Digest: ${p.digest}`)
      );
      decisionCard.append(cardHead, cmdPreview, digestRow);

      if (p.redacted) {
        decisionCard.append(
          el(
            'p',
            'ds-drawer-body',
            'Secret-bearing commands are never remotely approvable. Answer in your local terminal.'
          )
        );
      } else if (effectiveVerdict === 'pending') {
        const steerField = el('div', 'ds-steer-input-row');
        const sInput = el('input');
        sInput.type = 'text';
        sInput.value = steerNote;
        sInput.placeholder = 'Optional steering note…';
        sInput.setAttribute('aria-label', 'Optional steering note');
        sInput.addEventListener('input', e => {
          steerNote = e.target.value;
        });
        steerField.append(sInput);

        const memToggle = el('label', 'ds-switch-inline');
        const sw = el('input', 'ds-switch');
        sw.type = 'checkbox';
        sw.checked = rememberSteer;
        sw.addEventListener('change', () => {
          rememberSteer = sw.checked;
        });
        memToggle.append(sw, el('span', '', 'Save steering note to memory'));

        const btnRow = el('div', 'ds-phone-actions');
        const denyBtn = el('button', 'ds-button small', 'Deny & steer');
        denyBtn.type = 'button';
        denyBtn.addEventListener('click', () => {
          verdict = 'steered';
          markStepTried('step2');
          renderStep2();
        });
        const approveBtn = el('button', 'ds-button primary small', 'Approve once');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', () => {
          verdict = 'approved';
          markStepTried('step2');
          renderStep2();
        });
        btnRow.append(denyBtn, approveBtn);
        decisionCard.append(steerField, memToggle, btnRow);
      } else {
        const replayRow = el('div', 'ds-stage-actions');
        const resetBtn = el('button', 'ds-button small', 'Try another decision');
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => {
          verdict = 'pending';
          renderStep2();
        });
        replayRow.append(
          el('span', 'ds-drawer-body', `Decision delivered from ${surfaceLabel} and synced everywhere.`),
          resetBtn
        );
        decisionCard.append(replayRow);
      }

      rightPane.append(decisionCard);
      dual.append(win, rightPane);
      body.append(dual);

      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el(
          'span',
          '',
          'Supports Codex, Claude Code, Cursor, Gemini CLI, Devin, and OpenClaw. Answering in any one place dismisses the others.'
        ),
        pill('RFC 8291/8292 Web Push', { tone: 'neutral' })
      );
      host.replaceChildren(bar, body, foot);
    };
    renderStep2();
  }
}

// ── Step 3: Spheres Policy Compiler, Smart Filing & Zero-Bleed Recall ────────
{
  const host = document.getElementById('stage-step-3');
  if (host) {
    let activeTab = 'policy'; // 'policy' | 'quarantine' | 'recall'

    // Tab 1 state: Policy compiler
    const presets = [
      {
        label: 'Never let Business ChatGPT read personal notes',
        toggles: {
          effect: 'deny',
          read: true,
          write: false,
          spheres: ['personal'],
          subjects: ['label:business-chatgpt'],
          topicPatterns: [],
          excludeTerms: [],
        },
      },
      {
        label: 'Require approval before Cursor writes client:acme',
        toggles: {
          effect: 'require_approval',
          read: false,
          write: true,
          spheres: ['client:acme'],
          subjects: ['provider:cursor'],
          topicPatterns: [],
          excludeTerms: [],
        },
      },
      {
        label: 'Allow Codex to read and write work and projects',
        toggles: {
          effect: 'allow',
          read: true,
          write: true,
          spheres: ['work', 'projects'],
          subjects: ['provider:codex'],
          topicPatterns: [],
          excludeTerms: [],
        },
      },
    ];
    let nlInputText = presets[0].label;
    let toggles = structuredClone(presets[0].toggles);
    let enabledFeedback = '';

    // Tab 2 state: Filing & Quarantine
    const samples = [
      {
        id: 'mixed',
        chip: 'Mixed personal + client note (Quarantine!)',
        prompt: '“Coffee with Acme CFO on Q2 renewal — also move my Tuesday dentist appointment.”',
        quarantined: true,
        entry: 'Coffee with Acme CFO on Q2 renewal + Tuesday dentist appointment.',
      },
      {
        id: 'project',
        chip: 'Project billing rule',
        prompt: '“Save for project billing: retries must key on a stable request_id header.”',
        quarantined: false,
        targetPath: 'projects/billing/retries',
        sphere: 'project:billing',
      },
      {
        id: 'client',
        chip: 'Client Acme SLA',
        prompt: '“Remember for client Acme: approved net-30 enterprise SLA.”',
        quarantined: false,
        targetPath: 'clients/acme/sla',
        sphere: 'client:acme',
      },
    ];
    let activeSampleId = 'mixed';
    let quarantineResolution = null;

    // Tab 3 state: Scoped Recall
    const recallAgents = {
      codex: { label: 'Codex', product: 'codex', cleared: ['work', 'projects'] },
      cursor: { label: 'Cursor', product: 'cursor', cleared: ['work', 'projects', 'client:acme'] },
      chatgpt: { label: 'Business ChatGPT', product: 'chatgpt', cleared: ['work'] },
    };
    let selectedAgent = 'codex';
    let selectedScope = 'project:billing';

    function formatBackTranslation(t) {
      const verb =
        t.effect === 'allow'
          ? 'Allow'
          : t.effect === 'require_approval'
            ? 'Require human approval for'
            : 'Deny';
      const ops = [t.read && 'read', t.write && 'write'].filter(Boolean).join(' and ') || 'read';
      return `${verb} ${ops} access to compartments [${t.spheres.join(', ')}] for [${t.subjects.join(', ')}].`;
    }

    function compileNaturalLanguage(raw) {
      const lower = raw.toLowerCase();
      const effect = /\b(require approval|review|quarantine|ask)\b/.test(lower)
        ? 'require_approval'
        : /\b(never|block|deny|forbid|don't|do not)\b/.test(lower)
          ? 'deny'
          : 'allow';
      const hasRead = /\bread|see|open|view\b/.test(lower);
      const hasWrite = /\bwrite|save|edit|modify\b/.test(lower);
      const read = hasRead || (!hasRead && !hasWrite);
      const write = hasWrite || (!hasRead && !hasWrite && effect !== 'deny');

      const spheres = [];
      if (/\bpersonal\b/.test(lower)) spheres.push('personal');
      if (/\bwork\b/.test(lower)) spheres.push('work');
      if (/\bprojects?\b/.test(lower)) spheres.push('projects');
      const clientMatch = lower.match(/client:([a-z0-9_-]+)/);
      if (clientMatch) spheres.push(`client:${clientMatch[1]}`);
      else if (/\bclients?\b/.test(lower)) spheres.push('client:acme');
      if (!spheres.length) spheres.push('personal');

      const subjects = [];
      if (/\bchatgpt\b/.test(lower)) subjects.push('label:business-chatgpt');
      if (/\bcodex\b/.test(lower)) subjects.push('provider:codex');
      if (/\bcursor\b/.test(lower)) subjects.push('provider:cursor');
      if (/\bclaude\b/.test(lower)) subjects.push('provider:claude');
      if (/\bantigravity\b/.test(lower)) subjects.push('provider:antigravity');
      if (!subjects.length) subjects.push('all');

      return { effect, read, write, spheres, subjects, topicPatterns: [], excludeTerms: [] };
    }

    const renderStep3 = () => {
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('shield-check'), 'Engram Console · Spheres & Memory Isolation');

      const tabSeg = el('div', 'ds-segmented');
      tabSeg.setAttribute('role', 'group');
      tabSeg.setAttribute('aria-label', 'Spheres interactive tabs');
      for (const [key, lbl] of [
        ['policy', '1. Plain-English rules'],
        ['quarantine', '2. Filing & Quarantine'],
        ['recall', '3. Zero-bleed recall'],
      ]) {
        const b = el('button', 'small', lbl);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(activeTab === key));
        b.addEventListener('click', () => {
          activeTab = key;
          markStepTried('step3');
          renderStep3();
        });
        tabSeg.append(b);
      }
      slidingIndicator(tabSeg, { key: 'step3-mode-tabs' });
      bar.append(title, tabSeg);

      const body = el('div', 'ds-stage-body');
      const consoleShell = el('div', 'ds-console-shell');
      const cTop = el('div', 'ds-console-topbar');
      const crumbs = el('div', 'ds-console-crumbs');
      crumbs.append(
        el('span', '', 'Acme Studio'),
        el('span', '', '/'),
        pill('TEAM', { tone: 'neutral' }),
        el('span', '', '/'),
        el(
          'strong',
          '',
          activeTab === 'policy'
            ? 'Spheres & Policies'
            : activeTab === 'quarantine'
              ? 'Compartment Quarantine'
              : 'Scoped Recall Inspector'
        )
      );
      cTop.append(
        crumbs,
        pill(
          activeTab === 'policy'
            ? enabledFeedback
              ? 'Policy active ✓'
              : '1:1 compiler'
            : activeTab === 'quarantine'
              ? 'Conformal taint guard'
              : '4.8 ms warm brief',
          { tone: 'accent' }
        )
      );

      const cBody = el('div', 'ds-console-body');

      if (activeTab === 'policy') {
        const presetRow = el('div', 'ds-preset-row');
        for (const p of presets) {
          const chip = el('button', 'ds-preset-chip', p.label);
          chip.type = 'button';
          chip.setAttribute('aria-pressed', String(nlInputText === p.label));
          chip.addEventListener('click', () => {
            nlInputText = p.label;
            toggles = structuredClone(p.toggles);
            enabledFeedback = '';
            markStepTried('step3');
            renderStep3();
          });
          presetRow.append(chip);
        }

        const inputRow = el('form', 'm-guide-inline-input');
        const input = el('input');
        input.type = 'text';
        input.value = nlInputText;
        input.setAttribute('aria-label', 'Plain-English scoping rule');
        input.placeholder = 'Type any rule, e.g. Never let Business ChatGPT read personal notes';
        const compileBtn = el('button', 'ds-button primary small', 'Preview rule');
        compileBtn.type = 'submit';
        inputRow.append(input, compileBtn);
        inputRow.addEventListener('submit', e => {
          e.preventDefault();
          nlInputText = input.value.trim() || presets[0].label;
          toggles = compileNaturalLanguage(nlInputText);
          enabledFeedback = '';
          markStepTried('step3');
          renderStep3();
        });

        const previewCard = policyTogglePreview({
          toggles,
          spheres: ['personal', 'work', 'projects', 'client:acme'],
          backTranslation: formatBackTranslation(toggles),
          glyph: icon('shield-check', { size: 15 }),
          confirmLabel: enabledFeedback ? 'Rule enabled ✓' : 'Confirm & enable policy',
          onChange: next => {
            toggles = next;
            enabledFeedback = '';
            markStepTried('step3');
            renderStep3();
          },
          onConfirm: next => {
            toggles = next;
            enabledFeedback = `Active rule: ${formatBackTranslation(next)}`;
            markStepTried('step3');
            renderStep3();
          },
        });
        cBody.append(presetRow, inputRow, previewCard);
      } else if (activeTab === 'quarantine') {
        const sample = samples.find(s => s.id === activeSampleId) || samples[0];
        const isPending = sample.quarantined && !quarantineResolution;

        const presetRow = el('div', 'ds-preset-row');
        for (const s of samples) {
          const chip = el('button', 'ds-preset-chip', s.chip);
          chip.type = 'button';
          chip.setAttribute('aria-pressed', String(s.id === activeSampleId));
          chip.addEventListener('click', () => {
            activeSampleId = s.id;
            quarantineResolution = null;
            markStepTried('step3');
            renderStep3();
          });
          presetRow.append(chip);
        }

        const promptRow = el('div', 'ds-replica-row');
        const pm = el('div', 'ds-replica-row-main');
        pm.append(agentMark('claude-code', { size: 'sm', presence: 'working' }));
        const pc = el('div', 'ds-replica-row-copy');
        pc.append(el('strong', '', 'Incoming remember call from Claude Code'), el('span', '', sample.prompt));
        pm.append(pc);
        promptRow.append(pm);
        cBody.append(presetRow, promptRow);

        if (isPending) {
          const qBanner = el('div', 'ds-drain-banner');
          const qHead = el('div', 'ds-drain-head');
          qHead.append(
            el('span', '', 'Attention Quarantine · Mixed Personal + Client sensitivity'),
            pill('Needs 1-click route', { tone: 'warning' })
          );
          const qDesc = el(
            'p',
            'ds-drawer-body',
            `“${sample.entry}” touches both [personal] and [client:acme]. Choose where it belongs so personal notes never leak into a client folder:`
          );
          const qActions = el('div', 'ds-stage-actions');
          for (const [label, dest, primary] of [
            ['Route to clients/acme/renewal', 'clients/acme/renewal', true],
            ['Keep in personal/appointments', 'personal/appointments', false],
            ['Discard write', 'rejected', false],
          ]) {
            const b = el('button', primary ? 'ds-button primary small' : 'ds-button small', label);
            b.type = 'button';
            b.addEventListener('click', () => {
              quarantineResolution = dest;
              markStepTried('step3');
              renderStep3();
            });
            qActions.append(b);
          }
          qBanner.append(qHead, qDesc, qActions);
          cBody.append(qBanner);
        }

        const activePath = sample.quarantined ? quarantineResolution : sample.targetPath;
        const cabinet = el('div', 'ds-cabinet');
        for (const [pathStr, sphereTag, textStr] of [
          ['projects/billing/retries', 'project:billing', 'Background-job retries must key on a stable request_id header.'],
          ['clients/acme/sla', 'client:acme', 'Acme Corp net-30 enterprise SLA (isolated client compartment).'],
          [
            'clients/acme/renewal',
            'client:acme',
            quarantineResolution === 'clients/acme/renewal'
              ? 'Routed from quarantine: Q2 renewal follow-up with Acme CFO (dentist note stripped).'
              : 'Isolated client renewal drawer.',
          ],
          [
            'personal/appointments',
            'personal',
            quarantineResolution === 'personal/appointments'
              ? 'Routed from quarantine: Tuesday dentist appointment (private to you).'
              : 'Private personal notes — invisible to team and client agents.',
          ],
        ]) {
          if (pathStr === 'clients/acme/renewal' && quarantineResolution !== 'clients/acme/renewal') continue;
          const d = el('div', 'ds-drawer');
          if (activePath === pathStr) d.dataset.highlight = 'true';
          const dh = el('div', 'ds-drawer-head');
          const dp = el('span', 'ds-drawer-path');
          dp.append(lucideSpan(sphereTag === 'personal' ? 'lock' : 'folder'), pathStr);
          dh.append(
            dp,
            pill(activePath === pathStr ? `${sphereTag} · Saved ✓` : sphereTag, {
              tone: activePath === pathStr ? 'success' : 'neutral',
            })
          );
          d.append(dh, el('p', 'ds-drawer-body', textStr));
          cabinet.append(d);
        }
        cBody.append(cabinet);
      } else {
        const ag = recallAgents[selectedAgent];
        const canReadProject = ag.cleared.includes('projects');
        const canReadAcme = ag.cleared.includes('client:acme');

        const controlsRow = el('div', 'ds-stage-actions');
        const agentSeg = el('div', 'ds-segmented');
        agentSeg.setAttribute('role', 'group');
        agentSeg.setAttribute('aria-label', 'Asking agent');
        for (const [id, info] of Object.entries(recallAgents)) {
          const b = el('button', 'small', info.label);
          b.type = 'button';
          b.setAttribute('aria-pressed', String(selectedAgent === id));
          b.addEventListener('click', () => {
            selectedAgent = id;
            markStepTried('step3');
            renderStep3();
          });
          agentSeg.append(b);
        }
        slidingIndicator(agentSeg, { key: 'step3-recall-agent' });

        const scopeSeg = el('div', 'ds-segmented');
        scopeSeg.setAttribute('role', 'group');
        scopeSeg.setAttribute('aria-label', 'Recall scope');
        for (const [sc, lbl] of [
          ['project:billing', 'project: "billing"'],
          ['client:acme', 'client: "acme"'],
          ['personal', 'sphere: "personal"'],
        ]) {
          const b = el('button', 'small', lbl);
          b.type = 'button';
          b.setAttribute('aria-pressed', String(selectedScope === sc));
          b.addEventListener('click', () => {
            selectedScope = sc;
            markStepTried('step3');
            renderStep3();
          });
          scopeSeg.append(b);
        }
        slidingIndicator(scopeSeg, { key: 'step3-recall-scope' });
        controlsRow.append(agentSeg, scopeSeg);
        cBody.append(controlsRow);

        const cabinet = el('div', 'ds-cabinet');
        const rows = [
          {
            path: 'projects/billing/retries',
            icon: selectedScope === 'project:billing' && !canReadProject ? 'lock' : 'folder',
            allowed: selectedScope === 'project:billing' && canReadProject,
            blocked: selectedScope === 'project:billing' && !canReadProject,
            tagOk: 'Returned · Observed',
            tagBlocked: `Blocked (${ag.label} lacks projects)`,
            tagExcluded: 'Excluded by scope',
            bodyOk: 'Match #1 [project:billing]: “Retries key on request_id; run --dry-run before migrations.”',
            bodyBlocked: `${ag.label} is only cleared for [work]; repository drawers stay hidden.`,
            bodyExcluded: 'Omitted for this query so context stays focused.',
          },
          {
            path: 'clients/acme/sla',
            icon: selectedScope === 'client:acme' && !canReadAcme ? 'lock' : 'shield-check',
            allowed: selectedScope === 'client:acme' && canReadAcme,
            blocked: selectedScope === 'client:acme' && !canReadAcme,
            tagOk: 'Returned · Isolated client:acme',
            tagBlocked: `Blocked (${ag.label} lacks client:acme)`,
            tagExcluded: 'Excluded (anti-client-creep)',
            bodyOk: 'Match #1 [client:acme]: “Enterprise net-30 SLA.” Other clients and personal notes excluded.',
            bodyBlocked: `${ag.label} is not cleared for client:acme — zero client bleed.`,
            bodyExcluded: 'Automatically excluded during project queries to prevent client creep.',
          },
          {
            path: 'personal/taxes-2026',
            icon: 'lock',
            allowed: false,
            blocked: selectedScope === 'personal',
            tagOk: '',
            tagBlocked: 'Blocked by Sphere policy',
            tagExcluded: 'Locked personal drawer',
            bodyOk: '',
            bodyBlocked: `Denied: ${ag.label} cannot read sphere [personal].`,
            bodyExcluded: 'Private personal notes stay invisible to coding and business agents.',
          },
        ];

        for (const r of rows) {
          const d = el('div', 'ds-drawer');
          if (r.allowed) d.dataset.highlight = 'true';
          else if (r.blocked) d.dataset.blocked = 'true';
          else d.dataset.excluded = 'true';
          const dh = el('div', 'ds-drawer-head');
          const dp = el('span', 'ds-drawer-path');
          dp.append(lucideSpan(r.icon), r.path);
          dh.append(
            dp,
            pill(r.allowed ? r.tagOk : r.blocked ? r.tagBlocked : r.tagExcluded, {
              tone: r.allowed ? 'success' : r.blocked ? 'danger' : 'neutral',
            })
          );
          d.append(
            dh,
            el('p', 'ds-drawer-body', r.allowed ? r.bodyOk : r.blocked ? r.bodyBlocked : r.bodyExcluded)
          );
          cabinet.append(d);
        }
        cBody.append(cabinet);
      }

      consoleShell.append(cTop, cBody);
      body.append(consoleShell);

      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el(
          'span',
          '',
          enabledFeedback ||
            'Every rule is enforced deterministically by Rust + PostgreSQL lattice checks — never by hoping a prompt behaves.'
        )
      );
      host.replaceChildren(bar, body, foot);
    };
    renderStep3();
  }
}

// ── Step 4: Live CRDT Workboard & 1-Click Zero-Paste Handoffs ────────────────
{
  const host = document.getElementById('stage-step-4');
  if (host) {
    const targets = {
      cursor: {
        label: 'Cursor',
        product: 'cursor',
        caption: 'cursor:// deep link prefill',
        windowTitle: 'Cursor — ~/repos/billing (Prompt Prefilled)',
        deliveryNote: 'Opened ~/repos/billing and prefilled Cursor composer via cursor:// deep link — zero ⌘V.',
      },
      codex: {
        label: 'Codex in Warp',
        product: 'codex',
        caption: 'Opens Warp in repo & starts Codex',
        windowTitle: 'Warp — codex in ~/repos/billing',
        deliveryNote: 'Opened Warp in ~/repos/billing and launched Codex with the pickup prompt automatically.',
      },
      chatgpt: {
        label: 'ChatGPT Web',
        product: 'chatgpt',
        caption: 'Opens web chat prefilled',
        windowTitle: 'chatgpt.com — Scoped Prompt Prefilled',
        deliveryNote: 'Opened ChatGPT Web with the task pickup prompt prefilled and copied a backup to clipboard.',
      },
    };

    let targetId = 'cursor';
    let phase = 'ready'; // 'ready' | 'draining' | 'launched'
    let showConflict = false;
    let resolvedWinner = null;
    let drainTimer = null;

    function clearDrainTimer() {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    }

    function startHandoff() {
      clearDrainTimer();
      markStepTried('step4');
      if (prefersReducedMotion(host)) {
        phase = 'launched';
        renderStep4();
        return;
      }
      phase = 'draining';
      renderStep4();
      drainTimer = setTimeout(() => {
        phase = 'launched';
        renderStep4();
      }, 1250);
    }

    const renderStep4 = () => {
      const target = targets[targetId];
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('workflow'), 'CRDT Workboard Canvas + 1-Click Menu Bar Handoff');

      const stageActions = el('div', 'ds-stage-actions');
      const conflictToggle = el(
        'button',
        'ds-button small',
        showConflict ? 'Hide CRDT conflict' : 'Preview parallel edit (CRDT)'
      );
      conflictToggle.type = 'button';
      conflictToggle.addEventListener('click', () => {
        showConflict = !showConflict;
        markStepTried('step4');
        renderStep4();
      });
      stageActions.append(conflictToggle);
      bar.append(title, stageActions);

      const body = el('div', 'ds-stage-body');

      // Target selector + Hand off trigger
      const topControls = el('div', 'ds-replica-row');
      const targetSeg = el('div', 'ds-segmented');
      targetSeg.setAttribute('role', 'group');
      targetSeg.setAttribute('aria-label', 'Handoff target agent');
      for (const [id, info] of Object.entries(targets)) {
        const b = el('button', 'small', info.label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(targetId === id));
        b.addEventListener('click', () => {
          clearDrainTimer();
          targetId = id;
          phase = 'ready';
          markStepTried('step4');
          renderStep4();
        });
        targetSeg.append(b);
      }
      slidingIndicator(targetSeg, { key: 'step4-handoff-target' });

      const handoffBtn = el(
        'button',
        'ds-button primary small',
        phase === 'draining'
          ? 'Draining Claude Code…'
          : phase === 'launched'
            ? `Replay handoff → ${target.label}`
            : `Hand off → ${target.label}`
      );
      handoffBtn.type = 'button';
      handoffBtn.disabled = phase === 'draining';
      handoffBtn.addEventListener('click', startHandoff);
      topControls.append(targetSeg, handoffBtn);
      body.append(topControls);

      // Workboard Canvas Card with real contributor markStack!
      const canvasCard = el('div', 'ds-drawer');
      if (phase === 'launched') canvasCard.dataset.highlight = 'true';
      const ch = el('div', 'ds-drawer-head');
      const cp = el('span', 'ds-drawer-path');
      cp.append(lucideSpan('workflow'), 'Ship billing retry middleware · task_8f31c2');

      const contributors = el('div', 'ds-stage-actions');
      const stack = markStack(
        [
          agentMark('claude-code', { size: 'sm', label: 'Claude Code' }),
          agentMark('antigravity', { size: 'sm', label: 'Antigravity' }),
          agentMark(target.product, { size: 'sm', label: target.label }),
        ],
        { max: 3, label: 'Task contributors' }
      );
      contributors.append(
        stack,
        pill(
          phase === 'launched' ? `Active: ${target.label}` : 'feat/retries · 7a2c91e',
          { tone: phase === 'launched' ? 'success' : 'accent' }
        )
      );
      ch.append(cp, contributors);

      const nextStepText = resolvedWinner
        ? `Resolved next step (${resolvedWinner}): ${
            resolvedWinner === 'codex'
              ? 'Run pg16 integration suite & deploy staging right away.'
              : 'Add webhook idempotency header tests first before staging deploy.'
          }`
        : phase === 'launched'
          ? 'Checkpoint r4 drained cleanly · Observed git state: branch feat/retries (7a2c91e), 2 dirty files (src/retry.ts, test/retry.test.ts).'
          : 'Done: Schema + request_id retry lock (Claude Code) · Next: Verify integration tests & ship.';
      canvasCard.append(ch, el('p', 'ds-drawer-body', nextStepText));
      body.append(canvasCard);

      if (phase === 'draining') {
        const drain = el('div', 'ds-drain-banner');
        const dh = el('div', 'ds-drain-head');
        dh.append(
          el('span', '', `Graceful drain · Asking Claude Code for final checkpoint before opening ${target.label}…`),
          el('span', '', '1.2s')
        );
        const dd = el(
          'p',
          'ds-drawer-body',
          'engramd sends a one-shot drain directive and captures git branch + modified files so nothing in flight is lost.'
        );
        const da = el('div', 'ds-stage-actions');
        const forceBtn = el('button', 'ds-button primary small', 'Launch immediately');
        forceBtn.type = 'button';
        forceBtn.addEventListener('click', () => {
          clearDrainTimer();
          phase = 'launched';
          renderStep4();
        });
        da.append(forceBtn);
        drain.append(dh, dd, da);
        body.append(drain);
      }

      if (phase === 'launched') {
        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.setAttribute('aria-hidden', 'true');
        dots.append(el('span'), el('span'), el('span'));
        wbar.append(
          dots,
          el('span', 'ds-window-title', target.windowTitle),
          pill('Zero ⌘V Prefilled', { tone: 'success' })
        );

        const pre = el('pre', 'ds-window-body');
        pre.append(
          el('span', 'ds-term-prompt', '› '),
          el(
            'span',
            '',
            'Pick up engram task "Ship billing retry middleware" (task_8f31c2). Call resume_task, recheck feat/retries (7a2c91e), and continue from the next step.\n'
          ),
          el(
            'span',
            'ds-term-muted',
            '  ⏺ engram · resume_task id:"task_8f31c2" → Loaded checkpoint r4 + 2 dirty files\n'
          ),
          el('span', 'ds-term-ok', `✓ ${target.deliveryNote}`)
        );
        win.append(wbar, pre);
        body.append(win);
      }

      if (showConflict) {
        const conflictCard = conflictChoiceCard({
          field: 'next',
          glyph: icon('circle-alert', { size: 15 }),
          branches: [
            {
              actor: 'claude-code',
              updated_at_ms: Date.UTC(2026, 11, 14, 4, 10, 0),
              value: 'Add webhook idempotency header tests first before staging deploy.',
            },
            {
              actor: 'codex',
              updated_at_ms: Date.UTC(2026, 11, 14, 4, 11, 0),
              value: 'Run pg16 integration suite & deploy staging right away.',
            },
          ],
          onResolve: branch => {
            resolvedWinner = branch.actor;
            showConflict = false;
            markStepTried('step4');
            renderStep4();
          },
        });
        body.append(conflictCard);
      }

      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el('span', '', `Delivery mode for ${target.label}: ${target.caption}`),
        pill('CRDT LWW-Element-Set', { tone: 'neutral' })
      );
      host.replaceChildren(bar, body, foot);
    };
    renderStep4();
  }
}

// ── Under the Hood: 5 Radical Systems & Math Bets Explorer ───────────────────
{
  const host = document.getElementById('stage-under-hood');
  if (host) {
    const bets = [
      {
        id: 'ppr',
        chip: '1 · Bi-temporal PPR + Submodular packing',
        moduleLabel: 'crates/engram-core/src/graph_engine.rs',
        badge: '(1 - 1/e)/2 knapsack',
      },
      {
        id: 'conformal',
        chip: '2 · Split Conformal taint lattice',
        moduleLabel: 'crates/engram-core/src/conformal.rs · lattice.rs',
        badge: 'C-ABI bun:ffi',
      },
      {
        id: 'crdt',
        chip: '3 · Vector-clock MV-Register CRDTs',
        moduleLabel: 'crates/engram-core/src/crdt.rs',
        badge: 'Zero silent overwrites',
      },
      {
        id: 'webpush',
        chip: '4 · Digest-bound RFC 8291 Web Push',
        moduleLabel: 'crates/engramd/src/remote_control.rs · web-push.ts',
        badge: 'SHA-256 + AES-128-GCM',
      },
      {
        id: 'keychain',
        chip: '5 · Keychain vault + live IDE/OS radar',
        moduleLabel: 'crates/engramd/src/keychain.rs · handoff.rs',
        badge: 'Zero plaintext dotfiles',
      },
    ];

    let activeBet = 'ppr';
    let tightBudget = false;
    let timeTravel = false;
    let conformalCase = 'mixed'; // 'clean' | 'mixed' | 'tainted'
    let crdtMode = 'concurrent'; // 'concurrent' | 'causal'
    let pushCase = 'verified'; // 'verified' | 'tampered' | 'secret'
    let keychainTab = 'dotfiles'; // 'dotfiles' | 'radar'

    const renderUnderHood = () => {
      const current = bets.find(b => b.id === activeBet) || bets[0];
      const jump = document.querySelector('[data-jump="underhood"]');

      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('code'), current.moduleLabel);
      bar.append(title, pill(current.badge, { tone: 'accent' }));

      const body = el('div', 'ds-stage-body');
      const presetRow = el('div', 'ds-preset-row');
      presetRow.setAttribute('role', 'group');
      presetRow.setAttribute('aria-label', 'Under the hood systems bets');
      for (const b of bets) {
        const chip = el('button', 'ds-preset-chip', b.chip);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(b.id === activeBet));
        chip.addEventListener('click', () => {
          activeBet = b.id;
          if (jump) jump.dataset.done = 'true';
          renderUnderHood();
        });
        presetRow.append(chip);
      }
      body.append(presetRow);

      const dual = el('div', 'ds-dual-stage');

      if (activeBet === 'ppr') {
        const naive = el('div', 'ds-console-shell');
        const nTop = el('div', 'ds-console-topbar');
        nTop.append(el('span', '', 'Typical vector memory wrapper'), pill('Top-K cosine dump', { tone: 'danger' }));
        const nBody = el('div', 'ds-console-body');
        for (const [slug, tag, tone, desc] of [
          ['projects/billing/retries-old', 'Stale · Poisoned', 'danger', '“Retry failed invoices via 60s cron.” (Superseded 12 days ago, still high cosine similarity!)'],
          ['projects/billing/retries-dup', 'Duplicate #2', 'warning', 'Near-duplicate chunk repeating the same webhook retry paragraph — wastes 340 B of budget.'],
          ['clients/acme/billing-terms', 'Client bleed', 'danger', 'Cross-compartment hit pulled in solely because “billing” matched cosine Top-K.'],
        ]) {
          const d = el('div', 'ds-drawer');
          if (tone === 'danger') d.dataset.blocked = 'true';
          const dh = el('div', 'ds-drawer-head');
          const dp = el('span', 'ds-drawer-path');
          dp.append(lucideSpan('circle-alert'), slug);
          dh.append(dp, pill(tag, { tone }));
          d.append(dh, el('p', 'ds-drawer-body', desc));
          nBody.append(d);
        }
        naive.append(nTop, nBody);

        const right = el('div', 'ds-console-shell');
        const rTop = el('div', 'ds-console-topbar');
        rTop.append(el('strong', '', 'Engram Rust Bi-Temporal PPR + Knapsack'), pill(tightBudget ? '420 / 450 B packed' : '810 / 900 B packed', { tone: 'success' }));
        const rBody = el('div', 'ds-console-body');

        const controls = el('div', 'ds-stage-actions');
        const budgetBtn = el('button', 'ds-button small', tightBudget ? 'Budget: 450 B (tight)' : 'Budget: 900 B (standard)');
        budgetBtn.type = 'button';
        budgetBtn.addEventListener('click', () => {
          tightBudget = !tightBudget;
          if (jump) jump.dataset.done = 'true';
          renderUnderHood();
        });
        const auditBtn = el('button', timeTravel ? 'ds-button primary small' : 'ds-button small', timeTravel ? 'Time-travel audit: ON' : 'Time-travel as-of: NOW');
        auditBtn.type = 'button';
        auditBtn.addEventListener('click', () => {
          timeTravel = !timeTravel;
          if (jump) jump.dataset.done = 'true';
          renderUnderHood();
        });
        controls.append(budgetBtn, auditBtn);
        rBody.append(controls);

        const items = [
          [
            'projects/billing/retries@v2',
            'PPR #1 · +3 entities',
            'highlight',
            'Valid now (tx_to: ∞): “Key retries on stable request_id; run --dry-run before migrations.”',
          ],
          ...(tightBudget
            ? []
            : [
                [
                  'projects/billing/webhooks',
                  'PPR #2 · +2 entities',
                  'highlight',
                  'Diffused via [[retries]] wiki-link: “Verify Stripe HMAC before enqueueing billing_jobs.”',
                ],
              ]),
          [
            'projects/billing/retries@v1',
            timeTravel ? 'Historical as-of T-14d' : 'Pruned (valid_to < now)',
            timeTravel ? 'highlight' : 'excluded',
            timeTravel
              ? 'Audit replay: showing superseded cron decision active 14 days ago.'
              : 'Bi-temporal edge closed when v2 superseded it — never pollutes current prompts.',
          ],
          [
            'clients/acme/billing-terms',
            '0.000 PPR mass',
            'excluded',
            'Sphere-clamped transition matrix zeros edges crossing into unauthorized client drawers.',
          ],
        ];
        for (const [slug, tag, st, desc] of items) {
          const d = el('div', 'ds-drawer');
          if (st === 'highlight') d.dataset.highlight = 'true';
          else d.dataset.excluded = 'true';
          const dh = el('div', 'ds-drawer-head');
          const dp = el('span', 'ds-drawer-path');
          dp.append(lucideSpan(st === 'highlight' ? 'brain' : 'lock'), slug);
          dh.append(dp, pill(tag, { tone: st === 'highlight' ? 'success' : 'neutral' }));
          d.append(dh, el('p', 'ds-drawer-body', desc));
          rBody.append(d);
        }
        right.append(rTop, rBody);
        dual.append(naive, right);
      } else if (activeBet === 'conformal') {
        const naive = el('div', 'ds-console-shell');
        const nTop = el('div', 'ds-console-topbar');
        nTop.append(el('span', '', 'Prompt-only privacy (“please don’t leak”)'), pill('Probabilistic guess', { tone: 'danger' }));
        const nBody = el('div', 'ds-console-body');
        const nd = el('div', 'ds-drawer');
        nd.dataset.blocked = 'true';
        const ndh = el('div', 'ds-drawer-head');
        const ndp = el('span', 'ds-drawer-path');
        ndp.append(lucideSpan('triangle-alert'), 'clients/acme/meeting-notes');
        ndh.append(ndp, pill('Leaked personal note!', { tone: 'danger' }));
        nd.append(
          ndh,
          el(
            'p',
            'ds-drawer-body',
            'An LLM classifier picks the single highest-argmax folder and silently writes “Move my Tuesday therapy appointment” straight into a team-visible client folder.'
          )
        );
        nBody.append(nd);
        naive.append(nTop, nBody);

        const right = el('div', 'ds-console-shell');
        const rTop = el('div', 'ds-console-topbar');
        rTop.append(
          el('strong', '', 'Split Conformal Prediction + Taint Lattice'),
          pill(conformalCase === 'clean' ? '|C(x)| = 1 · Auto-filed' : '|C(x)| > 1 · Quarantined', {
            tone: conformalCase === 'clean' ? 'success' : 'warning',
          })
        );
        const rBody = el('div', 'ds-console-body');
        const seg = el('div', 'ds-stage-actions');
        for (const [k, lbl] of [
          ['mixed', 'Mixed client + personal'],
          ['clean', 'Clean billing rule'],
          ['tainted', 'Tainted session write'],
        ]) {
          const b = el('button', conformalCase === k ? 'ds-button primary small' : 'ds-button small', lbl);
          b.type = 'button';
          b.addEventListener('click', () => {
            conformalCase = k;
            if (jump) jump.dataset.done = 'true';
            renderUnderHood();
          });
          seg.append(b);
        }
        rBody.append(seg);

        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.append(el('span'), el('span'), el('span'));
        wbar.append(
          dots,
          el('span', 'ds-window-title', 'bun:ffi → engram_eval_conformal_json'),
          pill('0.08 ms', { tone: 'neutral' })
        );
        const pre = el('pre', 'ds-window-body');
        if (conformalCase === 'clean') {
          pre.textContent =
            'input: "Key billing retries on stable request_id header"\n' +
            'alpha: 0.10  quantile_q_hat: 0.28\n' +
            'prediction_set C(x): ["project:billing"]  // singleton!\n' +
            'verdict: ALLOW → projects/billing/retries';
        } else if (conformalCase === 'mixed') {
          pre.textContent =
            'input: "Acme Q2 SLA approved; also reschedule Tuesday therapy"\n' +
            'alpha: 0.10  quantile_q_hat: 0.28\n' +
            'prediction_set C(x): ["client:acme", "personal"]  // |C(x)| = 2\n' +
            'verdict: QUARANTINE + paragraph_split (refuses to guess!)';
        } else {
          pre.textContent =
            'session_taint: ["personal"] → target: "work/sprint-notes"\n' +
            'effective_alpha: 0.05 (tightened under active personal taint)\n' +
            'non_interference_check: TAINT_OVERLAP_DETECTED\n' +
            'verdict: QUARANTINE → requires human clearance before cross-write';
        }
        win.append(wbar, pre);
        rBody.append(win);
        right.append(rTop, rBody);
        dual.append(naive, right);
      } else if (activeBet === 'crdt') {
        const naive = el('div', 'ds-console-shell');
        const nTop = el('div', 'ds-console-topbar');
        nTop.append(el('span', '', 'Standard SQL task board'), pill('Silent lost update', { tone: 'danger' }));
        const nBody = el('div', 'ds-console-body');
        const nd = el('div', 'ds-drawer');
        nd.dataset.blocked = 'true';
        const ndh = el('div', 'ds-drawer-head');
        const ndp = el('span', 'ds-drawer-path');
        ndp.append(lucideSpan('circle-x'), 'UPDATE tasks SET next_step = ...');
        ndh.append(ndp, pill('Claude overwritten', { tone: 'danger' }));
        nd.append(
          ndh,
          el(
            'p',
            'ds-drawer-body',
            'Claude Code and Codex checkpoint 140 ms apart. The second UPDATE overwrites the row; Claude’s security test step vanishes without a trace.'
          )
        );
        nBody.append(nd);
        naive.append(nTop, nBody);

        const right = el('div', 'ds-console-shell');
        const rTop = el('div', 'ds-console-topbar');
        rTop.append(
          el('strong', '', 'Rust Vector-Clock MV-Register + LWW-Set'),
          pill(crdtMode === 'concurrent' ? '2 branches preserved' : 'Causal auto-fold ✓', {
            tone: crdtMode === 'concurrent' ? 'warning' : 'success',
          })
        );
        const rBody = el('div', 'ds-console-body');
        const seg = el('div', 'ds-stage-actions');
        for (const [k, lbl] of [
          ['concurrent', 'Concurrent parallel writes'],
          ['causal', 'Causal sequential handoff'],
        ]) {
          const b = el('button', crdtMode === k ? 'ds-button primary small' : 'ds-button small', lbl);
          b.type = 'button';
          b.addEventListener('click', () => {
            crdtMode = k;
            if (jump) jump.dataset.done = 'true';
            renderUnderHood();
          });
          seg.append(b);
        }
        rBody.append(seg);

        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.append(el('span'), el('span'), el('span'));
        wbar.append(
          dots,
          el('span', 'ds-window-title', 'MvRegister::merge(&branch_a, &branch_b)'),
          pill('Commutative', { tone: 'neutral' })
        );
        const pre = el('pre', 'ds-window-body');
        pre.textContent =
          crdtMode === 'concurrent'
            ? 'branch_a (claude): clock {claude: 2, codex: 1} → "Add HMAC header tests"\n' +
              'branch_b (codex):  clock {claude: 1, codex: 2} → "Deploy staging migration"\n' +
              'dominance: incomparable (neither clock dominates)\n' +
              'survivors: [branch_a, branch_b] → surfaced side-by-side in Workboard!'
            : 'branch_a (claude): clock {claude: 2, codex: 1}\n' +
              'branch_b (cursor): clock {claude: 2, codex: 2, cursor: 1} // read r4 first!\n' +
              'dominance: clock_strictly_dominates(branch_b, branch_a) == true\n' +
              'survivors: [branch_b] → clean zero-noise fast-forward!';
        win.append(wbar, pre);
        rBody.append(win);
        right.append(rTop, rBody);
        dual.append(naive, right);
      } else if (activeBet === 'webpush') {
        const naive = el('div', 'ds-console-shell');
        const nTop = el('div', 'ds-console-topbar');
        nTop.append(el('span', '', 'Stuck local CLI or unverified relay'), pill('Blocked or risky', { tone: 'danger' }));
        const nBody = el('div', 'ds-console-body');
        const nd = el('div', 'ds-drawer');
        nd.dataset.blocked = 'true';
        const ndh = el('div', 'ds-drawer-head');
        const ndp = el('span', 'ds-drawer-path');
        ndp.append(lucideSpan('terminal'), 'Codex / Gemini CLI in background tab');
        ndh.append(ndp, pill('Idle 4 hours', { tone: 'warning' }));
        nd.append(
          ndh,
          el(
            'p',
            'ds-drawer-body',
            'You step out for coffee; an agent hits a single [y/n] prompt in Warp tab #6 and stalls your entire pipeline — or a naive relay forwards raw secrets to the cloud.'
          )
        );
        nBody.append(nd);
        naive.append(nTop, nBody);

        const right = el('div', 'ds-console-shell');
        const rTop = el('div', 'ds-console-topbar');
        rTop.append(
          el('strong', '', '<5ms Rust Hook + SHA-256 Digest + RFC 8291 Push'),
          pill(
            pushCase === 'verified'
              ? 'Digest matched ✓'
              : pushCase === 'tampered'
                ? 'Mismatch rejected!'
                : 'Scrubbed locally',
            { tone: pushCase === 'verified' ? 'success' : 'danger' }
          )
        );
        const rBody = el('div', 'ds-console-body');
        const seg = el('div', 'ds-stage-actions');
        for (const [k, lbl] of [
          ['verified', 'Valid phone approval'],
          ['tampered', 'Tampered scope test'],
          ['secret', 'sk_live_* secret test'],
        ]) {
          const b = el('button', pushCase === k ? 'ds-button primary small' : 'ds-button small', lbl);
          b.type = 'button';
          b.addEventListener('click', () => {
            pushCase = k;
            if (jump) jump.dataset.done = 'true';
            renderUnderHood();
          });
          seg.append(b);
        }
        rBody.append(seg);

        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.append(el('span'), el('span'), el('span'));
        wbar.append(
          dots,
          el('span', 'ds-window-title', 'engram-hook ↔ RFC 8291 Push'),
          pill('ECDH P-256', { tone: 'neutral' })
        );
        const pre = el('pre', 'ds-window-body');
        if (pushCase === 'verified') {
          pre.textContent =
            '1. engram-hook hashes (tool, cmd, cwd) → sha256:8f31c2a9…d41e (1.8 ms)\n' +
            '2. Simultaneous fan-out: Mac menu bar (<10 ms) + iOS Web Push (VAPID ES256)\n' +
            '3. Phone approves digest 8f31c2a9…d41e via isolated epr_* runtime key\n' +
            '4. Local hook verifies SHA-256 byte-for-byte → unblocks terminal, dismisses menu bar!';
        } else if (pushCase === 'tampered') {
          pre.textContent =
            'local_digest:    sha256:8f31c2a9…d41e ("psql -f 004_retry_key.sql")\n' +
            'approved_digest: sha256:00dead99…f110 (scope altered in transit!)\n' +
            'engram-hook: DIGEST_MISMATCH → remote approval hard-rejected locally.';
        } else {
          pre.textContent =
            'detected: Authorization: Bearer sk_live_51N...\n' +
            'redact.rs: secret-bearing scope flagged BEFORE leaving localhost\n' +
            'remote_approvable: false → push alert notifies you without transmitting secret.';
        }
        win.append(wbar, pre);
        rBody.append(win);
        right.append(rTop, rBody);
        dual.append(naive, right);
      } else {
        const naive = el('div', 'ds-console-shell');
        const nTop = el('div', 'ds-console-topbar');
        nTop.append(el('span', '', 'Standard MCP dotfile installers'), pill('Plaintext keys on disk', { tone: 'danger' }));
        const nBody = el('div', 'ds-console-body');
        const nd = el('div', 'ds-drawer');
        nd.dataset.blocked = 'true';
        const ndh = el('div', 'ds-drawer-head');
        const ndp = el('span', 'ds-drawer-path');
        ndp.append(lucideSpan('circle-alert'), '~/.claude.json · ~/.codex/config.toml');
        ndh.append(ndp, pill('Exposed to backups', { tone: 'danger' }));
        nd.append(
          ndh,
          el(
            'p',
            'ds-drawer-body',
            'Typical setup scripts paste raw long-lived bearer tokens into 5+ JSON/TOML dotfiles in your home folder — readable by any script or dotfile backup.'
          )
        );
        nBody.append(nd);
        naive.append(nTop, nBody);

        const right = el('div', 'ds-console-shell');
        const rTop = el('div', 'ds-console-topbar');
        rTop.append(
          el('strong', '', 'macOS Keychain Vault + Live IDE & OS Radar'),
          pill(keychainTab === 'dotfiles' ? '0 secrets on disk' : '3 live sessions', { tone: 'success' })
        );
        const rBody = el('div', 'ds-console-body');
        const seg = el('div', 'ds-stage-actions');
        for (const [k, lbl] of [
          ['dotfiles', 'Inspect config written to disk'],
          ['radar', 'Inspect live process + IDE radar'],
        ]) {
          const b = el('button', keychainTab === k ? 'ds-button primary small' : 'ds-button small', lbl);
          b.type = 'button';
          b.addEventListener('click', () => {
            keychainTab = k;
            if (jump) jump.dataset.done = 'true';
            renderUnderHood();
          });
          seg.append(b);
        }
        rBody.append(seg);

        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.append(el('span'), el('span'), el('span'));
        wbar.append(
          dots,
          el('span', 'ds-window-title', keychainTab === 'dotfiles' ? '~/.codex/config.toml' : 'engramd live radar'),
          pill(keychainTab === 'dotfiles' ? 'Keychain' : 'SQLite + OS', { tone: 'neutral' })
        );
        const pre = el('pre', 'ds-window-body');
        pre.textContent =
          keychainTab === 'dotfiles'
            ? '[mcp_servers.engram]\n' +
              'url = "http://127.0.0.1:41937/mcp/codex"\n' +
              '# ↑ Zero API keys in dotfiles! engramd injects credentials from\n' +
              '#   macOS Keychain (SecItemCopyMatching) + queues offline writes in SQLite WAL.'
            : '• Antigravity IDE → read-only conversation_summaries.db + workspace URI → engram (Running)\n' +
              '• Codex (Warp)    → process tree + ~/.codex/state_5.sqlite thread → billing (Bash)\n' +
              '• Claude Code     → engram-hook heartbeat + git HEAD receipt → inference (Active)';
        win.append(wbar, pre);
        rBody.append(win);
        right.append(rTop, rBody);
        dual.append(naive, right);
      }

      body.append(dual);
      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el('span', '', 'Open source under MIT — inspect every Rust crate in crates/engram-core and crates/engramd on GitHub.'),
        pill('35 Rust + 1,583 Bun tests', { tone: 'neutral' })
      );
      host.replaceChildren(bar, body, foot);
    };
    renderUnderHood();
  }
}

// ── Verified Reproducible Benchmarks Stage (/guide#benchmarks) ────────────────
{
  const host = document.getElementById('stage-benchmarks');
  if (host) {
    const SUITE_REPRO_CMD = 'cargo build --release --workspace && bun benchmarks/run.ts';
    const LONGMEMEVAL_REPRO_CMD = 'cargo build --release -p engram-core-ffi && bun benchmarks/longmemeval.ts';
    const tabs = [
      {
        id: 'retrieval',
        label: '1 · Retrieval & token packing',
        cards: [
          {
            title: 'Active Truth Top-1 (after v1 → v2 → v3 superseding)',
            sample: 'N = 120',
            rows: [
              ['accent', 'Engram Bi-Temporal PPR', '100.0%', 100],
              ['', 'Cosine Top-K baseline', '7.5%', 7.5],
            ],
            note: 'Historical decisions often score higher cosine similarity than concise updates; active bi-temporal supersession edges close stale versions.',
          },
          {
            title: 'Stale Decision Poisoning in Top-2 (lower is better)',
            sample: 'N = 120',
            rows: [
              ['accent', 'Engram Bi-Temporal PPR', '0.0%', 0],
              ['danger', 'Cosine Top-K baseline', '100.0% poisoned', 100],
            ],
            note: 'Measures how often a superseded v1/v2 rule enters the agent’s Top-2 recalled context.',
          },
          {
            title: 'Distinct Entity Coverage in 768 B Wire Budget',
            sample: 'N = 80',
            rows: [
              ['accent', 'Engram Submodular Knapsack', '100.0% (0% dupes)', 100],
              ['', 'Greedy score Top-K', '14.3% (66.7% dupes)', 14.3],
            ],
            note: 'Two-pass (1 - 1/e)/2 submodular packing maximizes distinct @actors, flags, and schemas per byte.',
          },
          {
            title: '1-Hop Linked Dependency Recall@2 & Time-Travel Replay',
            sample: 'N = 120',
            rows: [
              ['accent', 'Engram PPR @2 (Time-travel: 100%)', '54.2%', 54.2],
              ['', 'Cosine Top-K @2 (no graph edges)', '0.0%', 0],
            ],
            note: 'Surfaces [[wiki-linked]] safety companions even when they share zero query keywords, while preserving 100% as-of T-20d replay.',
          },
        ],
      },
      {
        id: 'isolation',
        label: '2 · Compartment firewall & 8-agent CRDT',
        cards: [
          {
            title: 'Adversarial Cross-Sphere & Client-Bleed Leakage (lower is better)',
            sample: 'N = 120',
            rows: [
              ['accent', 'Engram Sphere-Clamped PPR', '0.0% leaked', 0],
              ['danger', 'Unscoped workspace vector store', '100.0% leaked', 100],
            ],
            note: 'Tested against 0.95–0.99 lexical/vector trap notes in personal/* and clients/globex/* with cross-sphere wiki-links.',
          },
          {
            title: 'Mixed Personal + Client Write Leakage (lower is better)',
            sample: 'N = 80',
            rows: [
              ['accent', 'Engram Split Conformal Lattice', '0.0% (100% quarantined)', 0],
              ['danger', 'Single-label argmax classifier', '100.0% leaked', 100],
            ],
            note: '40 mixed/tainted writes all route to Attention Quarantine, while 40/40 (100%) clean single-sphere writes auto-file.',
          },
          {
            title: '8-Agent Concurrent Workboard Checkpoint Survival',
            sample: '800 writes',
            rows: [
              ['accent', 'Engram Vector-Clock MvRegister CRDT', '100.0% survived', 100],
              ['danger', 'SQL row Last-Write-Wins UPDATE', '12.5% (87.5% lost)', 12.5],
            ],
            note: '8 agents checkpointing in parallel across 100 rounds; verified 100% order-commutative across forward and reverse arrival orders.',
          },
          {
            title: 'Concurrent Lead Next-Step Proposal Preservation',
            sample: '200 proposals',
            rows: [
              ['accent', 'Engram MvRegister side-by-side branches', '100.0% preserved', 100],
              ['danger', 'SQL row Last-Write-Wins UPDATE', '0.0% both kept', 0],
            ],
            note: 'When Claude Code and Codex propose different next steps simultaneously, both branches survive for a 1-click merge.',
          },
        ],
      },
      {
        id: 'latency',
        label: '3 · Real hardware latency & footprint',
        cards: [
          {
            title: 'Rust FFI Hot-Path Security & Redaction (Apple M4 · bun:ffi)',
            sample: '2,000 calls',
            rows: [
              ['accent', '3-Way Secret Redactor (redact.rs)', 'p50 1.3 µs · p95 1.7 µs', 3],
              ['accent', 'Lattice + Split Conformal Scope Check', 'p50 8.6 µs · p95 12.7 µs', 9],
            ],
            note: 'Zero network calls and zero LLM invocations on the security boundary.',
          },
          {
            title: 'Bi-Temporal PPR + PostgreSQL 16 pgvector Hybrid Recall',
            sample: '700 runs',
            rows: [
              ['accent', 'Rust FFI 48-Node PPR + Submodular Pack', 'p50 0.45 ms · p95 0.75 ms', 16],
              ['accent', 'Postgres 16 HNSW + GIN FTS + PPR (240 rows)', 'p50 2.59 ms · p95 8.61 ms', 42],
            ],
            note: 'Measured against live pgvector/pgvector:pg16 HNSW cosine + ts_rank_cd full-text search + Rust graph diffusion.',
          },
          {
            title: 'Native engram-hook ↔ engramd Unix-Socket OS Process Round-Trip',
            sample: '100 spawns',
            rows: [
              ['accent', 'Full Mach-O spawn + redaction + SQLite WAL', 'p50 4.96 ms · p95 8.15 ms', 52],
            ],
            note: 'Includes spawning a fresh OS process, local secret scrubbing, Unix domain socket IPC, and encrypted SQLite WAL enqueue.',
          },
          {
            title: 'Compiled Native Footprint (Single Database, $0 Write Cost)',
            sample: '1 DB only',
            rows: [
              ['accent', 'engram-hook (1.55 MiB) · core-ffi (1.92 MiB) · engramd (5.16 MiB)', 'PostgreSQL 16 only', 18],
              ['', 'Typical 4-DB Python/JVM memory stack', 'Postgres + Redis + Chroma + Neo4j + PyTorch', 100],
            ],
            note: 'Zero JVM, zero PyTorch container, and $0.00 in external LLM extraction fees.',
          },
        ],
      },
      {
        id: 'longmemeval',
        label: '4 · LongMemEval-S (500 Qs)',
        reproCmd: LONGMEMEVAL_REPRO_CMD,
        reproLabel: 'Reproduce locally ($0 API cost · 63s cached): ',
        rawFileLabel: 'Raw longmemeval.json',
        rawFileUrl: 'https://github.com/Ani-HQ/engram/blob/main/benchmarks/results/longmemeval.json',
        cards: [
          {
            title: 'Overall LongMemEval-S Session Recall@5 (R@1: 88.5% · MRR: 92.1%)',
            sample: 'N = 470',
            rows: [
              ['accent', 'Engram Bi-Temporal Turn-Graph ($0 API)', '97.0% (R@10: 98.5%)', 97],
              ['', 'Whole-Session Okapi BM25 baseline', '97.2% (NDCG@5: 88.8%)', 97.2],
              ['', 'Whole-Session Cosine-64 baseline', '38.7% (R@1: 14.9%)', 38.7],
            ],
            note: 'Evaluated on HuggingFace xiaowu0162/longmemeval-cleaned (470 answerable Qs; 30 _abs abstention items excluded). Engram leads Recall@1 (88.5%), All-Evidence@5 (92.3%), NDCG@5 (89.7%), and MRR (92.1%).',
          },
          {
            title: 'Multi-Session Synthesis Recall@5 (Cross-Conversation Facts)',
            sample: 'N = 121',
            rows: [
              ['accent', 'Engram Bi-Temporal Turn-Graph', '99.2% (R@10: 100%)', 99.2],
              ['', 'Whole-Session Okapi BM25 baseline', '96.7% (All-Ev@5: 84.1%)', 96.7],
              ['', 'Whole-Session Cosine-64 baseline', '42.1%', 42.1],
            ],
            note: 'Cross-session rare-entity edges + Personalized PageRank boost multi-session synthesis (+2.5 pts Recall@5, +4.2 pts All-Evidence@5 over flat BM25).',
          },
          {
            title: 'Knowledge-Update & Temporal-Reasoning Recall@5',
            sample: 'N = 199',
            rows: [
              ['accent', 'Knowledge-Update Recall@5 (R@1: 98.6%)', '100.0% (MRR: 99.3%)', 100],
              ['accent', 'Temporal-Reasoning Recall@5 (NDCG@5: 85.4%)', '94.5% (BM25: 96.1%)', 94.5],
            ],
            note: 'ACT-R temporal decay elevates fresher state updates without LLM reranking; single-session user (64 Qs) & assistant (56 Qs) both score 100% Recall@5.',
          },
          {
            title: 'Per-Query Recall Latency & API Cost on LongMemEval-S',
            sample: '$0.00 API',
            rows: [
              ['accent', 'Engram Rust FFI PPR Query (48–56 passages)', 'p50 3.54 ms · p95 6.87 ms', 14],
              ['', 'Whole-Session BM25 scan baseline', 'p50 10.18 ms · p95 18.06 ms', 40],
              ['', 'Whole-Session Cosine-64 baseline', 'p50 25.21 ms · p95 53.01 ms', 100],
            ],
            note: '2.9x faster query execution than flat Session-BM25 and 7.1x faster than Cosine-64, with $0.00 spent on external LLM or embedding APIs.',
          },
        ],
      },
    ];

    let activeTabId = 'retrieval';

    const renderBenchmarks = () => {
      const current = tabs.find(t => t.id === activeTabId) || tabs[0];
      const reproCmd = current.reproCmd || SUITE_REPRO_CMD;
      const reproLabel = current.reproLabel || 'Reproduce locally in ~20s: ';
      const rawFileLabel = current.rawFileLabel || 'Raw latest.json';
      const rawFileUrl = current.rawFileUrl || 'https://github.com/Ani-HQ/engram/blob/main/benchmarks/results/latest.json';
      const jump = document.querySelector('[data-jump="benchmarks"]');

      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('trophy'), 'Apple M4 (arm64) · PostgreSQL 16.16 · rustc 1.99.1 · Bun 1.3.10');

      const barActions = el('div', 'ds-stage-actions');
      const copyBtn = el('button', 'ds-copy');
      copyBtn.type = 'button';
      const copyTxt = el('span', '', 'Copy reproduce command');
      copyBtn.append(lucideSpan('copy'), copyTxt);
      copyBtn.addEventListener('click', async () => {
        if (jump) jump.dataset.done = 'true';
        try {
          await navigator.clipboard.writeText(reproCmd);
          copyBtn.dataset.copied = 'true';
          copyTxt.textContent = 'Copied command';
        } catch {
          copyTxt.textContent = reproCmd;
        }
        setTimeout(() => {
          delete copyBtn.dataset.copied;
          copyTxt.textContent = 'Copy reproduce command';
        }, 1600);
      });
      barActions.append(copyBtn);
      bar.append(title, barActions);

      const body = el('div', 'ds-stage-body');
      const tabRow = el('div', 'ds-preset-row');
      tabRow.setAttribute('role', 'group');
      tabRow.setAttribute('aria-label', 'Benchmark categories');
      for (const t of tabs) {
        const chip = el('button', 'ds-preset-chip', t.label);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(t.id === activeTabId));
        chip.addEventListener('click', () => {
          activeTabId = t.id;
          if (jump) jump.dataset.done = 'true';
          renderBenchmarks();
        });
        tabRow.append(chip);
      }
      body.append(tabRow);

      const grid = el('div', 'ds-bench-grid');
      for (const c of current.cards) {
        const card = el('article', 'ds-bench-card');
        const head = el('div', 'ds-bench-head');
        head.append(el('h3', 'ds-bench-title', c.title), pill(c.sample, { tone: 'neutral' }));

        const rows = el('div', 'ds-bench-rows');
        for (const [tone, lbl, valStr, pctVal] of c.rows) {
          const r = el('div', 'ds-bench-row');
          if (tone) r.dataset.tone = tone;
          const meta = el('div', 'ds-bench-meta');
          meta.append(el('span', 'ds-bench-label', lbl), el('span', 'ds-bench-val', valStr));
          const track = el('div', 'ds-bench-track');
          const fill = el('span', 'ds-bench-fill');
          fill.style.setProperty('--ds-bench-pct', `${Math.max(2, pctVal)}%`);
          track.append(fill);
          r.append(meta, track);
          rows.append(r);
        }
        card.append(head, rows, el('p', 'ds-bench-note', c.note));
        grid.append(card);
      }
      body.append(grid);

      const foot = el('div', 'ds-stage-foot');
      const reproLine = el('span', '');
      reproLine.append(
        reproLabel,
        el('code', '', reproCmd)
      );
      const links = el('div', 'ds-stage-actions');
      const resLink = el('a', 'ds-button small', 'View RESULTS.md');
      resLink.href = 'https://github.com/Ani-HQ/engram/blob/main/benchmarks/RESULTS.md';
      const jsonLink = el('a', 'ds-button small', rawFileLabel);
      jsonLink.href = rawFileUrl;
      links.append(resLink, jsonLink);
      foot.append(reproLine, links);

      host.replaceChildren(bar, body, foot);
    };
    renderBenchmarks();
  }
}
