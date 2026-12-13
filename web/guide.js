import {
  pill,
  slidingIndicator,
  swapContent,
  conflictChoiceCard,
  policyTogglePreview,
  prefersReducedMotion,
} from './design-system.js';
import { icon } from './icons.js';
import { agentVisual, visualIcon } from './tooling.js';

const triedSteps = new Set();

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

function agentMark(product, size = 24) {
  return visualIcon(agentVisual(product), size);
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
    const count = ['step1', 'step2', 'step3', 'step4', 'step5'].filter(k => triedSteps.has(k)).length;
    swapContent(progressText, count === 5 ? 'All 5 steps tried — ready to ship' : `${count} of 5 steps tried`);
  }
}

// ── 0. Interactive Mental Model Stage ────────────────────────────────────────
{
  const host = document.getElementById('stage-mental-model');
  if (host) {
    const scenarios = [
      {
        id: 'save',
        button: '1. Claude Code saves a billing rule',
        activeAgent: 'claude-code',
        beamLabel: 'remember · project:"billing"',
        beamState: 'active',
        workboardText: 'Workboard updated · ready_for:deploy',
        caption: 'Claude Code files directly into projects/billing/retries and updates the live Workboard canvas.',
        drawers: {
          personal: { state: 'idle', note: 'personal/travel — untouched (Tokyo flight notes)' },
          billing: { state: 'highlight', note: 'projects/billing/retries — Saved: "Background retries must key on a stable request ID."' },
          acme: { state: 'idle', note: 'clients/acme/sla — isolated client drawer (net-30 SLA)' },
        },
      },
      {
        id: 'block',
        button: '2. Business ChatGPT tries personal notes',
        activeAgent: 'chatgpt',
        beamLabel: 'Blocked by Sphere policy',
        beamState: 'blocked',
        workboardText: 'Zero personal data exposed',
        caption: 'Your plain-English Sphere rule stops Business ChatGPT at the gate before any personal note is read.',
        drawers: {
          personal: { state: 'blocked', note: 'personal/travel — Denied: Business ChatGPT is not cleared for sphere [personal].' },
          billing: { state: 'idle', note: 'projects/billing/retries — available to cleared work & coding agents' },
          acme: { state: 'excluded', note: 'clients/acme/sla — isolated client compartment' },
        },
      },
      {
        id: 'recall',
        button: '3. Codex recalls billing (no client bleed)',
        activeAgent: 'codex',
        beamLabel: 'recall · project:"billing"',
        beamState: 'active',
        workboardText: 'Picked up next step · ready_for:deploy',
        caption: 'Codex gets the exact billing retry rule on Turn 1 while unrelated client drawers stay excluded automatically.',
        drawers: {
          personal: { state: 'excluded', note: 'personal/travel — excluded (outside project scope)' },
          billing: { state: 'highlight', note: 'projects/billing/retries — Returned [Observed]: "Retries key on a stable request ID."' },
          acme: { state: 'excluded', note: 'clients/acme/sla — excluded automatically (anti-client-creep)' },
        },
      },
    ];

    let activeId = 'save';

    const render = () => {
      const current = scenarios.find(s => s.id === activeId) || scenarios[0];
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('layers'), 'Click a scenario to trace how context moves');
      bar.append(title, pill(current.workboardText, { tone: current.beamState === 'blocked' ? 'danger' : 'accent' }));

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
          triedSteps.add('overview');
          const jump = document.querySelector('[data-jump="overview"]');
          if (jump) jump.dataset.done = 'true';
          render();
        });
        presets.append(chip);
      }

      const grid = el('div', 'ds-conduit-grid');
      const agentList = el('ul', 'ds-replica-list');
      for (const [prod, label, role] of [
        ['claude-code', 'Claude Code', 'Cleared: work, projects'],
        ['chatgpt', 'Business ChatGPT', 'Cleared: work (personal blocked)'],
        ['codex', 'Codex', 'Cleared: work, projects'],
      ]) {
        const li = el('li', 'ds-replica-row');
        li.dataset.connected = String(prod === current.activeAgent);
        const main = el('div', 'ds-replica-row-main');
        main.append(agentMark(prod, 24));
        const copy = el('div', 'ds-replica-row-copy');
        copy.append(el('strong', '', label), el('span', '', role));
        main.append(copy);
        if (prod === current.activeAgent) {
          li.append(main, pill(current.beamState === 'blocked' ? 'Blocked' : 'Active', { tone: current.beamState === 'blocked' ? 'danger' : 'accent' }));
        } else {
          li.append(main);
        }
        agentList.append(li);
      }

      const beam = el('div', 'ds-conduit-beam');
      beam.dataset.flow = current.beamState;
      const beamText = el('span', '', current.beamLabel);
      const track = el('div', 'ds-conduit-track');
      beam.append(beamText, track);

      const cabinet = el('div', 'ds-cabinet');
      for (const [key, pathLabel, iconName] of [
        ['billing', 'projects/billing/retries', 'folder'],
        ['personal', 'personal/travel', 'lock'],
        ['acme', 'clients/acme/sla', 'shield-check'],
      ]) {
        const info = current.drawers[key];
        const drawer = el('div', 'ds-drawer');
        if (info.state === 'highlight') drawer.dataset.highlight = 'true';
        if (info.state === 'blocked') drawer.dataset.blocked = 'true';
        if (info.state === 'excluded') drawer.dataset.excluded = 'true';
        const head = el('div', 'ds-drawer-head');
        const pathSpan = el('span', 'ds-drawer-path');
        pathSpan.append(lucideSpan(iconName), pathLabel);
        const stateTag = info.state === 'highlight'
          ? pill('In scope', { tone: 'success' })
          : info.state === 'blocked'
            ? pill('Blocked', { tone: 'danger' })
            : info.state === 'excluded'
              ? pill('Excluded', { tone: 'neutral' })
              : pill('Isolated', { tone: 'neutral' });
        head.append(pathSpan, stateTag);
        drawer.append(head, el('p', 'ds-drawer-body', info.note));
        cabinet.append(drawer);
      }

      grid.append(agentList, beam, cabinet);
      body.append(presets, grid);

      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', current.caption), el('span', '', 'Simulated component'));
      host.replaceChildren(bar, body, foot);
    };
    render();
  }
}

// ── Path Switcher + Step 1 (Connect Agents) ──────────────────────────────────
{
  const switcher = document.getElementById('guide-path-switcher');
  const stage1 = document.getElementById('stage-step-1');
  const timeLabel = document.getElementById('step1-time-label');
  const leadCopy = document.getElementById('step1-lead-copy');
  const checklist = document.getElementById('step1-checklist');

  let currentPath = 'mac';
  let macPhase = 'unlinked'; // unlinked | device_code | online
  const connectedAgents = new Set(['claude-code']);
  let cliRunning = false;
  let cliLines = [];

  if (switcher) {
    slidingIndicator(switcher, { key: 'guide-setup-path' });
  }

  function updateStep1Copy() {
    if (!timeLabel || !leadCopy || !checklist) return;
    if (currentPath === 'mac') {
      swapContent(timeLabel, '~2 minutes · macOS 14+ (.dmg)');
      swapContent(leadCopy, 'Download and open the signed Mac menu bar app. It scans your Mac for installed coding agents, stores tokens in the macOS Keychain, and auto-wires sub-5ms lifecycle hooks in one click.');
      checklist.replaceChildren(
        ...[
          'Open Engram.app in your top menu bar and click Sign in & Connect Mac',
          'Approve the 8-character device code in your browser',
          'Click Connect all — Keychain tokens, SKILL.md, and engram-hook wire up automatically',
        ].map(line => { const li = el('li'); li.append(el('span', '', line)); return li; })
      );
    } else if (currentPath === 'cli') {
      swapContent(timeLabel, '~3 minutes · macOS, Linux & WSL');
      swapContent(leadCopy, 'Prefer the terminal? Run one guided command. It discovers supported MCP clients on your computer, verifies identity, and syncs portable SKILL.md taxonomy instructions without touching unrelated config.');
      checklist.replaceChildren(
        ...[
          'Run npx -y @ani-hq/engram-mcp@latest in any terminal',
          'Approve the browser verification prompt (or paste a workspace token)',
          'Restart your coding agent once so it loads the new MCP server',
        ].map(line => { const li = el('li'); li.append(el('span', '', line)); return li; })
      );
    } else {
      swapContent(timeLabel, '~10 minutes · Docker Compose (MIT)');
      swapContent(leadCopy, 'Run the entire Engram stack — MCP gateway, Rust bi-temporal graph engine, PostgreSQL 16 + pgvector, Spheres, and Workboard — on your own machine or VPC under the MIT license.');
      checklist.replaceChildren(
        ...[
          'Boot the stack with docker compose up --build -d',
          'Create your local workspace and sign in at http://localhost:8080/app',
          'Point the Mac menu bar app or CLI at --host http://localhost:8080',
        ].map(line => { const li = el('li'); li.append(el('span', '', line)); return li; })
      );
    }
  }

  async function runCliSimulation(cmdKind) {
    if (cliRunning) return;
    cliRunning = true;
    markStepTried('step1');
    const sequence = cmdKind === 'docker'
      ? [
          '$ docker compose up --build -d',
          '✓ Container engram-postgres-1   Healthy (pgvector/pgvector:pg16)',
          '✓ Container engram-gateway-1    Started on http://localhost:8080 (Rust FFI active)',
          '$ npx @ani-hq/engram-mcp setup --host http://localhost:8080',
          '✓ Verified workspace "Local Studio" · Synced SKILL.md + MCP config for 4 agents',
        ]
      : [
          '$ npx -y @ani-hq/engram-mcp@latest',
          '→ Scanning installed MCP clients… found Claude Code, Codex, Cursor, Antigravity',
          '→ Browser code ENGR-4829 approved for workspace "Studio"',
          '✓ Patched MCP + synced managed SKILL.md (existing servers preserved)',
          '✓ Ready! Try: "Remember in Engram: retries use a stable request ID."',
        ];
    cliLines = [];
    renderStep1();
    const instant = prefersReducedMotion(stage1);
    for (const line of sequence) {
      if (!instant) await new Promise(r => setTimeout(r, 260));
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
      title.append(lucideSpan('plug-zap'), 'Recreated macOS Menu Bar & Engram.app');
      const resetBtn = el('button', 'ds-button text small', 'Reset');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', () => {
        macPhase = 'unlinked';
        connectedAgents.clear();
        connectedAgents.add('claude-code');
        renderStep1();
      });
      bar.append(title, resetBtn);

      const body = el('div', 'ds-stage-body');
      const shell = el('div', 'ds-menubar-shell');

      const strip = el('div', 'ds-menubar-strip');
      strip.append(el('span', '', 'macOS Menu Bar'));
      const tray = el('div', 'ds-menubar-tray');
      const triggerPill = el('span', 'ds-menubar-trigger-pill');
      triggerPill.append(lucideSpan('activity'), macPhase === 'online' ? `Engram · ${connectedAgents.size}` : 'Engram');
      tray.append(triggerPill, el('span', '', 'Tue 9:41 AM'));
      strip.append(tray);

      const pop = el('div', 'ds-menubar-popover');
      const head = el('div', 'ds-menubar-head');
      const brand = el('div', 'ds-menubar-brand');
      const logoImg = el('img');
      logoImg.src = '/brand/engram-mark.svg';
      logoImg.alt = '';
      logoImg.width = 26;
      logoImg.height = 26;
      const brandCopy = el('div');
      brandCopy.append(
        el('strong', '', 'Engram'),
        el('span', '', macPhase === 'online' ? 'Studio Workspace · Keychain Vault' : 'Local hub ready · Not signed in')
      );
      brand.append(logoImg, brandCopy);

      const liveTag = el('span', 'ds-live-tag');
      const dot = el('span', 'ds-live-dot');
      dot.dataset.active = String(macPhase === 'online');
      liveTag.append(dot, el('span', '', macPhase === 'online' ? 'Online' : 'Unlinked'));
      head.append(brand, liveTag);
      pop.append(head);

      if (macPhase === 'unlinked') {
        const promptCard = el('div', 'ds-drawer');
        promptCard.append(
          el('strong', '', 'Link this Mac in one click'),
          el('p', 'ds-drawer-body', 'Discovers installed coding agents automatically and keeps bearer keys inside the macOS Keychain instead of plaintext config files.')
        );
        const signInBtn = el('button', 'ds-button primary', 'Sign in & Connect Mac');
        signInBtn.type = 'button';
        signInBtn.addEventListener('click', () => {
          macPhase = 'device_code';
          markStepTried('step1');
          renderStep1();
        });
        pop.append(promptCard, signInBtn);
      } else if (macPhase === 'device_code') {
        const codeBox = el('div', 'ds-confirm-code');
        codeBox.append(
          el('p', 'ds-confirm-code-label', 'Confirm this code in your browser tab'),
          el('span', 'ds-confirm-code-value', 'ENGR-4829')
        );
        const approveBtn = el('button', 'ds-button primary', 'Simulate Browser Approval');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', () => {
          macPhase = 'online';
          markStepTried('step1');
          renderStep1();
        });
        pop.append(codeBox, approveBtn);
      } else {
        const kicker = el('div', 'ds-menubar-kicker');
        kicker.append(el('span', '', `AGENTS ON THIS MAC (${connectedAgents.size}/4)`));
        const allConnected = connectedAgents.size === 4;
        const connectAllBtn = el('button', allConnected ? 'ds-button small' : 'ds-button primary small', allConnected ? 'All 4 connected ✓' : 'Connect all (4)');
        connectAllBtn.type = 'button';
        connectAllBtn.disabled = allConnected;
        connectAllBtn.addEventListener('click', () => {
          for (const id of ['claude-code', 'codex', 'cursor', 'antigravity']) connectedAgents.add(id);
          markStepTried('step1');
          renderStep1();
        });
        kicker.append(connectAllBtn);
        pop.append(kicker);

        const list = el('ul', 'ds-replica-list');
        for (const [id, name, detail] of [
          ['claude-code', 'Claude Code', 'Keychain · engram-hook + SKILL.md wired'],
          ['codex', 'Codex', 'AST-safe config.toml · engram-hook wired'],
          ['cursor', 'Cursor', 'Local MCP hub · cursor:// deep link ready'],
          ['antigravity', 'Antigravity', 'Local MCP hub · Turn-1 injectSteps ready'],
        ]) {
          const isOn = connectedAgents.has(id);
          const row = el('li', 'ds-replica-row');
          row.dataset.connected = String(isOn);
          const main = el('div', 'ds-replica-row-main');
          main.append(agentMark(id, 24));
          const copy = el('div', 'ds-replica-row-copy');
          copy.append(el('strong', '', name), el('span', '', isOn ? detail : 'Installed on this Mac · Ready to connect'));
          main.append(copy);

          const toggleBtn = el('button', isOn ? 'ds-button small' : 'ds-button primary small', isOn ? 'Connected' : 'Connect');
          toggleBtn.type = 'button';
          toggleBtn.addEventListener('click', () => {
            if (isOn) connectedAgents.delete(id); else connectedAgents.add(id);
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
        el('span', '', macPhase === 'online' ? 'Zero plaintext eng_* tokens written to ~/.claude.json or ~/.codex/config.toml.' : 'Click "Sign in & Connect Mac" above to step through the device flow.'),
        pill('Keychain AES-256-GCM', { tone: 'neutral' })
      );
      stage1.replaceChildren(bar, body, foot);
    } else {
      const cmd = currentPath === 'docker'
        ? 'docker compose up --build -d'
        : 'npx -y @ani-hq/engram-mcp@latest';
      title.append(lucideSpan('terminal'), currentPath === 'docker' ? 'Self-hosted Docker Compose terminal' : 'Guided one-command CLI terminal');
      const actions = el('div', 'ds-stage-actions');
      const runBtn = el('button', 'ds-button primary small', cliRunning ? 'Running…' : 'Simulate command');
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
        setTimeout(() => { delete copyBtn.dataset.copied; copyLabel.textContent = 'Copy'; }, 1500);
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
            `# ${currentPath === 'docker' ? 'Start Postgres 16 + Rust engine + Gateway locally' : 'Discover and wire every installed agent in one go'}`,
            `$ ${cmd}`,
          ];
      linesToRender.forEach((ln, idx) => {
        const span = el('span', ln.startsWith('✓') ? 'ds-term-ok' : ln.startsWith('#') || ln.startsWith('→') ? 'ds-term-muted' : '');
        span.textContent = (idx > 0 ? '\n' : '') + ln;
        pre.append(span);
      });
      win.append(wbar, pre);
      body.append(win);

      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', 'Click "Simulate command" to preview the guided setup output, or "Copy" to run it for real.'));
      stage1.replaceChildren(bar, body, foot);
    }
  }

  if (switcher) {
    for (const btn of switcher.querySelectorAll('[data-path]')) {
      btn.addEventListener('click', () => {
        currentPath = btn.dataset.path;
        cliLines = [];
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

// ── Step 2: Live Spheres Policy Compiler ─────────────────────────────────────
{
  const host = document.getElementById('stage-step-2');
  if (host) {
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

    function formatBackTranslation(t) {
      const verb = t.effect === 'allow' ? 'Allow' : t.effect === 'require_approval' ? 'Require human approval for' : 'Deny';
      const ops = [t.read && 'read', t.write && 'write'].filter(Boolean).join(' and ') || 'read';
      const topics = t.topicPatterns?.length ? ` on topics [${t.topicPatterns.join(', ')}]` : '';
      const excl = t.excludeTerms?.length ? ` excluding [${t.excludeTerms.join(', ')}]` : '';
      return `${verb} ${ops} access to compartments [${t.spheres.join(', ')}]${topics} for [${t.subjects.join(', ')}]${excl}.`;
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
      if (!subjects.length) subjects.push('all');

      return { effect, read, write, spheres, subjects, topicPatterns: [], excludeTerms: [] };
    }

    const renderStep2 = () => {
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('shield-check'), 'Plain-English Policy → 1:1 Inspectable Toggles');
      bar.append(title, pill(enabledFeedback ? 'Policy active ✓' : 'Live compiler', { tone: enabledFeedback ? 'success' : 'accent' }));

      const body = el('div', 'ds-stage-body');

      const presetRow = el('div', 'ds-preset-row');
      for (const p of presets) {
        const chip = el('button', 'ds-preset-chip', p.label);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(nlInputText === p.label));
        chip.addEventListener('click', () => {
          nlInputText = p.label;
          toggles = structuredClone(p.toggles);
          enabledFeedback = '';
          markStepTried('step2');
          renderStep2();
        });
        presetRow.append(chip);
      }

      const inputRow = el('form', 'm-guide-inline-input');
      const input = el('input');
      input.type = 'text';
      input.value = nlInputText;
      input.setAttribute('aria-label', 'Plain-English scoping rule');
      input.placeholder = 'e.g. Never let Business ChatGPT read personal notes';
      const compileBtn = el('button', 'ds-button primary small', 'Preview rule');
      compileBtn.type = 'submit';
      inputRow.append(input, compileBtn);
      inputRow.addEventListener('submit', e => {
        e.preventDefault();
        nlInputText = input.value.trim() || presets[0].label;
        toggles = compileNaturalLanguage(nlInputText);
        enabledFeedback = '';
        markStepTried('step2');
        renderStep2();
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
          markStepTried('step2');
          renderStep2();
        },
        onConfirm: next => {
          toggles = next;
          enabledFeedback = `Enabled: ${formatBackTranslation(next)}`;
          markStepTried('step2');
          renderStep2();
        },
      });

      body.append(presetRow, inputRow, previewCard);

      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el('span', '', enabledFeedback || 'Every plain-English rule compiles into deterministic toggles — no LLM guessing at enforcement time.')
      );
      host.replaceChildren(bar, body, foot);
    };
    renderStep2();
  }
}

// ── Step 3: Smart Compartment Filing & Quarantine Router ─────────────────────
{
  const host = document.getElementById('stage-step-3');
  if (host) {
    const samples = [
      {
        id: 'project',
        chip: 'Save project billing rule',
        prompt: '“Save for project billing: background retries must use a stable request ID.”',
        quarantined: false,
        targetPath: 'projects/billing/retries',
        sphere: 'project:billing',
        entry: 'Background-job retries must key on a stable request ID to stay idempotent.',
      },
      {
        id: 'client',
        chip: 'Save client Acme SLA',
        prompt: '“Remember for client Acme: approved net-30 enterprise SLA and dedicated webhook secret.”',
        quarantined: false,
        targetPath: 'clients/acme/sla',
        sphere: 'client:acme',
        entry: 'Acme Corp approved on net-30 enterprise SLA with isolated webhook secret.',
      },
      {
        id: 'mixed',
        chip: 'Try mixed personal + client note (Quarantine!)',
        prompt: '“Had coffee with Acme CFO about Q2 renewal, and move my Tuesday dentist appointment.”',
        quarantined: true,
        entry: 'Coffee with Acme CFO on Q2 renewal + Tuesday dentist appointment.',
      },
    ];

    let activeSampleId = 'project';
    let quarantineResolution = null; // null | 'personal/appointments' | 'clients/acme/renewal' | 'rejected'

    const renderStep3 = () => {
      const sample = samples.find(s => s.id === activeSampleId) || samples[0];
      const isPendingQuarantine = sample.quarantined && !quarantineResolution;

      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('brain'), 'Claude Code → Deterministic Compartment Router');
      bar.append(
        title,
        pill(
          isPendingQuarantine
            ? 'Paused in Quarantine'
            : quarantineResolution === 'rejected'
              ? 'Rejected cleanly'
              : 'Filed & Observed',
          { tone: isPendingQuarantine ? 'warning' : quarantineResolution === 'rejected' ? 'neutral' : 'success' }
        )
      );

      const body = el('div', 'ds-stage-body');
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

      const promptBox = el('div', 'ds-replica-row');
      const pm = el('div', 'ds-replica-row-main');
      pm.append(agentMark('claude-code', 24));
      const pcopy = el('div', 'ds-replica-row-copy');
      pcopy.append(el('strong', '', 'Prompt to Claude Code'), el('span', '', sample.prompt));
      pm.append(pcopy);
      promptBox.append(pm);
      body.append(presetRow, promptBox);

      if (isPendingQuarantine) {
        const qBanner = el('div', 'ds-drain-banner');
        const qHead = el('div', 'ds-drain-head');
        qHead.append(el('span', '', 'Attention Quarantine · Mixed Personal + Client sensitivity detected'), pill('Needs 1-click decision', { tone: 'warning' }));
        const qDesc = el('p', 'ds-drawer-body', `“${sample.entry}” spans both [personal] and [client:acme]. Rather than guessing and leaking personal notes to a client drawer, Engram holds it for you:`);
        const qActions = el('div', 'ds-stage-actions');
        for (const [label, dest, primary] of [
          ['Route to clients/acme/renewal', 'clients/acme/renewal', true],
          ['Keep in personal/appointments', 'personal/appointments', false],
          ['Reject save', 'rejected', false],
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
        body.append(qBanner);
      }

      const activePath = sample.quarantined ? quarantineResolution : sample.targetPath;
      const drawers = [
        ['projects/billing/retries', 'project:billing', 'Background-job retries must key on a stable request ID.'],
        ['clients/acme/sla', 'client:acme', 'Acme Corp net-30 enterprise SLA (isolated client compartment).'],
        ['clients/acme/renewal', 'client:acme', quarantineResolution === 'clients/acme/renewal' ? 'Approved from quarantine: Q2 renewal follow-up with Acme CFO.' : 'Awaiting approved client notes.'],
        ['personal/appointments', 'personal', quarantineResolution === 'personal/appointments' ? 'Approved from quarantine: Tuesday dentist appointment.' : 'Private personal notes (never shared with team or client agents).'],
      ];

      const cabinet = el('div', 'ds-cabinet');
      for (const [pathStr, sphereTag, textStr] of drawers) {
        if (pathStr === 'clients/acme/renewal' && quarantineResolution !== 'clients/acme/renewal') continue;
        const d = el('div', 'ds-drawer');
        if (activePath === pathStr) d.dataset.highlight = 'true';
        const dh = el('div', 'ds-drawer-head');
        const dp = el('span', 'ds-drawer-path');
        dp.append(lucideSpan('folder'), pathStr);
        dh.append(dp, pill(activePath === pathStr ? `${sphereTag} · Just saved` : sphereTag, { tone: activePath === pathStr ? 'accent' : 'neutral' }));
        d.append(dh, el('p', 'ds-drawer-body', textStr));
        cabinet.append(d);
      }
      body.append(cabinet);

      const foot = el('div', 'ds-stage-foot');
      foot.append(
        el('span', '', isPendingQuarantine ? 'Conformal scoping prevented an ambiguous note from leaking across drawers.' : 'Every memory page gets clean frontmatter, bi-temporal validity edges, and compartment provenance.')
      );
      host.replaceChildren(bar, body, foot);
    };
    renderStep3();
  }
}

// ── Step 4: Turn-1 Preload & Scoped Zero-Bleed Recall ────────────────────────
{
  const host = document.getElementById('stage-step-4');
  if (host) {
    const agents = {
      codex: { label: 'Codex', product: 'codex', cleared: ['work', 'projects'] },
      cursor: { label: 'Cursor', product: 'cursor', cleared: ['work', 'projects', 'client:acme'] },
      chatgpt: { label: 'Business ChatGPT', product: 'chatgpt', cleared: ['work'] },
    };
    let selectedAgent = 'codex';
    let selectedScope = 'project:billing'; // project:billing | client:acme | personal

    const renderStep4 = () => {
      const ag = agents[selectedAgent];
      const canReadProject = ag.cleared.includes('projects');
      const canReadAcme = ag.cleared.includes('client:acme');
      const canReadPersonal = ag.cleared.includes('personal');

      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('search'), `${ag.label} · SessionStart Preload + Scoped Recall`);
      bar.append(title, pill('5.1 ms warm cache', { tone: 'accent' }));

      const body = el('div', 'ds-stage-body');

      const controlsRow = el('div', 'ds-stage-actions');
      const agentSeg = el('div', 'ds-segmented');
      agentSeg.setAttribute('role', 'group');
      agentSeg.setAttribute('aria-label', 'Asking agent');
      for (const [id, info] of Object.entries(agents)) {
        const b = el('button', 'small', info.label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(selectedAgent === id));
        b.addEventListener('click', () => {
          selectedAgent = id;
          markStepTried('step4');
          renderStep4();
        });
        agentSeg.append(b);
      }
      slidingIndicator(agentSeg, { key: 'step4-agent' });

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
          markStepTried('step4');
          renderStep4();
        });
        scopeSeg.append(b);
      }
      slidingIndicator(scopeSeg, { key: 'step4-scope' });
      controlsRow.append(agentSeg, scopeSeg);
      body.append(controlsRow);

      if (selectedAgent !== 'chatgpt') {
        const preloadRow = el('div', 'ds-replica-row');
        preloadRow.dataset.connected = 'true';
        const pm = el('div', 'ds-replica-row-main');
        pm.append(agentMark(ag.product, 24));
        const pc = el('div', 'ds-replica-row-copy');
        pc.append(
          el('strong', '', `Turn-1 SessionStart brief auto-injected into ${ag.label}`),
          el('span', '', 'engram-hook preloaded 1 open task ("Ship billing retry middleware") + recent billing architecture notes before prompt #1.')
        );
        pm.append(pc);
        preloadRow.append(pm, pill('engram-hook · 5.1ms', { tone: 'success' }));
        body.append(preloadRow);
      }

      const cabinet = el('div', 'ds-cabinet');
      // 1. Project drawer
      {
        const allowed = selectedScope === 'project:billing' && canReadProject;
        const blocked = selectedScope === 'project:billing' && !canReadProject;
        const d = el('div', 'ds-drawer');
        if (allowed) d.dataset.highlight = 'true';
        else if (blocked) d.dataset.blocked = 'true';
        else d.dataset.excluded = 'true';
        const dh = el('div', 'ds-drawer-head');
        const dp = el('span', 'ds-drawer-path');
        dp.append(lucideSpan(blocked ? 'lock' : 'folder'), 'projects/billing/retries');
        dh.append(
          dp,
          allowed
            ? pill('Returned · Observed', { tone: 'success' })
            : blocked
              ? pill(`Blocked (${ag.label} lacks projects)`, { tone: 'danger' })
              : pill('Excluded by scope filter', { tone: 'neutral' })
        );
        d.append(
          dh,
          el(
            'p',
            'ds-drawer-body',
            allowed
              ? 'Match #1 [project:billing]: “Background-job retries must key on a stable request ID.” (Clients excluded automatically.)'
              : blocked
                ? `${ag.label} is only cleared for [work]; project repositories stay hidden.`
                : 'Not loaded during this query so context stays tight.'
          )
        );
        cabinet.append(d);
      }

      // 2. Client Acme drawer
      {
        const allowed = selectedScope === 'client:acme' && canReadAcme;
        const blocked = selectedScope === 'client:acme' && !canReadAcme;
        const d = el('div', 'ds-drawer');
        if (allowed) d.dataset.highlight = 'true';
        else if (blocked) d.dataset.blocked = 'true';
        else d.dataset.excluded = 'true';
        const dh = el('div', 'ds-drawer-head');
        const dp = el('span', 'ds-drawer-path');
        dp.append(lucideSpan(blocked ? 'lock' : 'shield-check'), 'clients/acme/sla');
        dh.append(
          dp,
          allowed
            ? pill('Returned · Isolated client:acme', { tone: 'success' })
            : blocked
              ? pill(`Blocked (${ag.label} not cleared for client:acme)`, { tone: 'danger' })
              : pill('Excluded (anti-client-creep)', { tone: 'neutral' })
        );
        d.append(
          dh,
          el(
            'p',
            'ds-drawer-body',
            allowed
              ? 'Match #1 [client:acme]: “Enterprise net-30 SLA.” Unrelated clients (clients/beta/*) and personal notes remain excluded.'
              : blocked
                ? `${ag.label} does not have client:acme clearance — zero client bleed.`
                : 'Automatically excluded when recalling project:"billing" unless include_clients:true AND cleared.'
          )
        );
        cabinet.append(d);
      }

      // 3. Personal drawer
      {
        const blocked = selectedScope === 'personal' && !canReadPersonal;
        const d = el('div', 'ds-drawer');
        if (blocked) d.dataset.blocked = 'true';
        else d.dataset.excluded = 'true';
        const dh = el('div', 'ds-drawer-head');
        const dp = el('span', 'ds-drawer-path');
        dp.append(lucideSpan('lock'), 'personal/travel');
        dh.append(dp, pill(blocked ? 'Blocked by Sphere rule' : 'Locked personal drawer', { tone: blocked ? 'danger' : 'neutral' }));
        d.append(dh, el('p', 'ds-drawer-body', 'Personal travel & health notes stay completely invisible to coding and business agents.'));
        cabinet.append(d);
      }

      body.append(cabinet);
      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', `Active clearances for ${ag.label}: [${ag.cleared.join(', ')}]`));
      host.replaceChildren(bar, body, foot);
    };
    renderStep4();
  }
}

// ── Step 5: Live Workboard & 1-Click Graceful Handoff Simulator ──────────────
{
  const host = document.getElementById('stage-step-5');
  if (host) {
    const targets = {
      cursor: {
        label: 'Cursor',
        product: 'cursor',
        caption: 'Open folder & prefill (cursor:// deep link)',
        windowTitle: 'Cursor — ~/repos/billing (Prompt Prefilled)',
        deliveryNote: 'Opened ~/repos/billing and prefilled AI chat via cursor://anysphere.cursor-deeplink/prompt — zero ⌘V needed.',
      },
      codex: {
        label: 'Codex',
        product: 'codex',
        caption: 'Open Ghostty & start',
        windowTitle: 'Ghostty — codex in ~/repos/billing',
        deliveryNote: 'Launched Ghostty directly in ~/repos/billing and passed the pickup prompt automatically.',
      },
      chatgpt: {
        label: 'ChatGPT Web',
        product: 'chatgpt',
        caption: 'Open web chat & prefill',
        windowTitle: 'chatgpt.com — Prompt Prefilled',
        deliveryNote: 'Opened ChatGPT Web with ?q=<pickup_prompt> prefilled and copied backup to clipboard.',
      },
    };

    let targetId = 'cursor';
    let phase = 'ready'; // ready | draining | launched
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
      markStepTried('step5');
      if (prefersReducedMotion(host)) {
        phase = 'launched';
        renderStep5();
        return;
      }
      phase = 'draining';
      renderStep5();
      drainTimer = setTimeout(() => {
        phase = 'launched';
        renderStep5();
      }, 1500);
    }

    const renderStep5 = () => {
      const target = targets[targetId];
      const bar = el('div', 'ds-stage-bar');
      const title = el('span', 'ds-stage-title');
      title.append(lucideSpan('workflow'), 'Workboard Canvas + Menu Bar Handoff');
      const stageActions = el('div', 'ds-stage-actions');
      const conflictToggle = el('button', 'ds-button small', showConflict ? 'Hide CRDT conflict' : 'Preview parallel edit (CRDT)');
      conflictToggle.type = 'button';
      conflictToggle.addEventListener('click', () => {
        showConflict = !showConflict;
        markStepTried('step5');
        renderStep5();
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
          markStepTried('step5');
          renderStep5();
        });
        targetSeg.append(b);
      }
      slidingIndicator(targetSeg, { key: 'step5-target' });

      const handoffBtn = el(
        'button',
        'ds-button primary small',
        phase === 'draining'
          ? 'Draining Claude Code…'
          : phase === 'launched'
            ? `Replay handoff to ${target.label}`
            : `Hand off to ${target.label}`
      );
      handoffBtn.type = 'button';
      handoffBtn.disabled = phase === 'draining';
      handoffBtn.addEventListener('click', startHandoff);
      topControls.append(targetSeg, handoffBtn);
      body.append(topControls);

      // Workboard Canvas Card
      const canvasCard = el('div', 'ds-drawer');
      if (phase === 'launched') canvasCard.dataset.highlight = 'true';
      const ch = el('div', 'ds-drawer-head');
      const cp = el('span', 'ds-drawer-path');
      cp.append(lucideSpan('workflow'), 'Task: "Ship billing retry middleware" (task_8f31c2)');
      ch.append(
        cp,
        pill(
          phase === 'launched'
            ? `Assigned → ${target.label}`
            : 'Claude Code active in ~/repos/billing',
          { tone: phase === 'launched' ? 'success' : 'accent' }
        )
      );
      const nextStepText = resolvedWinner
        ? `Next (${resolvedWinner}): ${resolvedWinner === 'codex' ? 'Run pg16 integration suite & deploy staging' : 'Add webhook idempotency header tests first'}`
        : phase === 'launched'
          ? 'Checkpoint r4 saved · Observed git state: branch feat/retries (7a2c91e), 2 modified files (retry.ts, retry.test.ts).'
          : 'Objective: Key background retries on requestId · Next: Verify integration tests & deploy.';
      canvasCard.append(ch, el('p', 'ds-drawer-body', nextStepText));
      body.append(canvasCard);

      // Beat 1: Graceful Drain Banner
      if (phase === 'draining') {
        const drain = el('div', 'ds-drain-banner');
        const dh = el('div', 'ds-drain-head');
        dh.append(el('span', '', `Graceful drain · Asking Claude Code to save checkpoint before launching ${target.label}…`), el('span', '', '24s'));
        const dd = el('p', 'ds-drawer-body', 'engram-hook (or MCP proxy for hookless IDEs) injects a one-shot handoff directive so the active agent finishes its thought cleanly.');
        const da = el('div', 'ds-stage-actions');
        const forceBtn = el('button', 'ds-button primary small', 'Launch now');
        forceBtn.type = 'button';
        forceBtn.addEventListener('click', () => {
          clearDrainTimer();
          phase = 'launched';
          renderStep5();
        });
        const cancelBtn = el('button', 'ds-button small', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          clearDrainTimer();
          phase = 'ready';
          renderStep5();
        });
        da.append(forceBtn, cancelBtn);
        drain.append(dh, dd, da);
        body.append(drain);
      }

      // Beat 3: Target Agent Launched Window
      if (phase === 'launched') {
        const win = el('div', 'ds-window');
        const wbar = el('div', 'ds-window-bar');
        const dots = el('span', 'ds-window-dots');
        dots.setAttribute('aria-hidden', 'true');
        dots.append(el('span'), el('span'), el('span'));
        const wtitle = el('span', 'ds-window-title');
        wtitle.append(wtitle.ownerDocument ? el('span', '', target.windowTitle) : '');
        wbar.append(dots, wtitle, pill('Zero ⌘V Prefilled', { tone: 'success' }));

        const pre = el('pre', 'ds-window-body');
        const l1 = el('span', 'ds-term-prompt', '› ');
        const l2 = el('span', '', 'Pick up my engram task "Ship billing retry middleware" (task_8f31c2). Load it with resume_task, recheck the repo and tests, then keep going from its next step.\n');
        const l3 = el('span', 'ds-term-muted', '  Observed local state at handoff: branch feat/retries (7a2c91e); 2 dirty file(s): src/retry.ts, test/retry.test.ts\n');
        const l4 = el('span', 'ds-term-ok', `✓ ${target.deliveryNote}`);
        pre.append(l1, l2, l3, l4);
        win.append(wbar, pre);
        body.append(win);
      }

      // Optional CRDT Parallel Conflict Chooser (real Design System component!)
      if (showConflict) {
        const conflictCard = conflictChoiceCard({
          field: 'next',
          glyph: icon('circle-alert', { size: 15 }),
          branches: [
            {
              actor: 'claude-code',
              updated_at_ms: Date.UTC(2026, 11, 13, 9, 10, 0),
              value: 'Add webhook idempotency header tests first before staging deploy.',
            },
            {
              actor: 'codex',
              updated_at_ms: Date.UTC(2026, 11, 13, 9, 11, 0),
              value: 'Run pg16 integration suite & deploy staging right away.',
            },
          ],
          onResolve: branch => {
            resolvedWinner = branch.actor;
            showConflict = false;
            markStepTried('step5');
            renderStep5();
          },
        });
        body.append(conflictCard);
      }

      const foot = el('div', 'ds-stage-foot');
      foot.append(el('span', '', `${target.label} mode: ${target.caption}`));
      host.replaceChildren(bar, body, foot);
    };
    renderStep5();
  }
}
