// Live Remote Control console view (#remote).
// Consumes shared design-system primitives only; no inline styles and no hover underlines.
import { icon } from './icons.js';
import { agentVisual, visualIcon } from './tooling.js';
import {
  activityLoader,
  autonomySwitch,
  banner,
  diffView,
  emptyState,
  identityMark,
  liveFeedStrip,
  pill,
  pixelLoader,
  qrPairCard,
  queuedSteerCard,
  renderRichText,
  showToast,
  slidingIndicator,
  superAgentBar,
  surfaceCard,
  taintBanner,
  terminalGrid,
} from './design-system.js';
import {
  CLOUD_HOST_REGIONS,
  buildSshBootstrapCommand,
  canSpawnSessions,
  cloudHostStatusMeta,
  createRemoteControlClient,
  formatDigestPrefix,
  formatHostUptime,
  hostKindMeta,
  hostProviderMeta,
  inferHomeFromCatalog,
  routeSuperAgentCommand,
  statusMeta,
  tierMeta,
  validateCloudRepoUrl,
  validateCustomSpawnPath,
} from './remote-control-client.js';

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'disabled' || key === 'open' || key === 'hidden' || key === 'required') {
      node[key] = Boolean(value);
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function formatClockTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatTranscriptTime(timestampMs) {
  if (timestampMs == null || timestampMs === '') return '';
  try {
    const bi = typeof timestampMs === 'bigint' ? timestampMs : BigInt(String(timestampMs).trim());
    if (bi < -8_640_000_000_000_000n || bi > 8_640_000_000_000_000n) return '';
    const ms = Number(bi);
    if (!Number.isFinite(ms)) return '';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatFanOutValue(metrics) {
  const value = Number(metrics?.maxParallelAgents) || 0;
  if (value <= 0) return '—';
  return `${value.toFixed(1)}×`;
}

function formatReplyMs(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return 'Reply time unavailable';
  if (n < 1000) return `${Math.round(n)} ms avg reply`;
  return `${(n / 1000).toFixed(1)} s avg reply`;
}

export function renderHostBadge(hostCatalog) {
  if (!hostCatalog || typeof hostCatalog !== 'object') return null;
  const hostName = typeof hostCatalog.host === 'string' ? hostCatalog.host.trim() : '';
  const kind = hostKindMeta(hostCatalog.hostKind);
  const arch = typeof hostCatalog.hostArch === 'string' ? hostCatalog.hostArch.trim() : '';
  const uptime = formatHostUptime(hostCatalog.uptimeSec);
  const caption = [arch, uptime].filter(Boolean).join(' · ');
  if (!hostName && !kind && !caption) return null;

  let hostPill = null;
  if (kind) {
    hostPill = pill(kind.label, { tone: kind.tone, className: 'ds-rc-host-pill' });
    hostPill.replaceChildren(icon(kind.glyph, { size: 12 }), document.createTextNode(kind.label));
  }

  const osHint = typeof hostCatalog.hostOs === 'string' && hostCatalog.hostOs.trim()
    ? hostCatalog.hostOs.trim()
    : '';
  const titleParts = [hostName, kind?.label, osHint, caption].filter(Boolean);

  return h(
    'div',
    {
      class: 'ds-rc-host',
      'data-host-kind': kind?.id || '',
      role: 'group',
      'aria-label': `Connected host${hostName ? `: ${hostName}` : ''}`,
      title: titleParts.length > 0 ? titleParts.join(' · ') : null,
    },
    hostName ? h('span', { class: 'ds-rc-host-name' }, hostName) : null,
    hostPill,
    caption ? h('span', { class: 'ds-rc-host-meta' }, caption) : null,
  );
}

/**
 * Renders the sleek Multi-Host Switcher bar with compact host pills
 * (kind icon, status dot, active state) and a trailing `+ Add host` button.
 */
export function renderHostSwitcher(hosts, activeHostId, { onSelectHost, onAddHost, loading = false } = {}) {
  const list = Array.isArray(hosts) ? hosts : [];
  const bar = h('section', {
    class: 'ds-rc-host-switcher',
    role: 'region',
    'aria-label': 'Fleet hosts',
  });
  const pills = h('div', {
    class: 'ds-rc-host-pills',
    role: 'group',
    'aria-label': 'Select host',
  });

  if (list.length === 0) {
    pills.append(
      h(
        'span',
        { class: 'ds-rc-host-switcher-empty' },
        icon('terminal', { size: 13 }),
        loading ? 'Loading hosts…' : 'No hosts connected yet',
      ),
    );
  } else {
    for (const host of list) {
      if (!host || typeof host !== 'object') continue;
      const hostId = String(host.id || '');
      const kind = hostKindMeta(host.hostKind) || hostKindMeta('linux');
      const glyph = host.glyph || kind?.glyph || 'terminal';
      const status = String(host.status || 'stopped');
      const statusLabel = String(host.statusLabel || cloudHostStatusMeta(status).label);
      const isActive = activeHostId != null
        ? String(activeHostId).toLowerCase() === hostId.toLowerCase()
        : Boolean(host.active);
      const titleParts = [host.label || hostId, kind?.label, statusLabel, host.region].filter(Boolean);

      pills.append(
        h(
          'button',
          {
            type: 'button',
            class: 'ds-rc-host-chip',
            'data-host-id': hostId,
            'data-host-kind': kind?.id || 'linux',
            'data-host-status': status,
            'data-focus-key': `host:${hostId}`,
            'aria-pressed': String(isActive),
            'aria-label': `${host.label || hostId} (${statusLabel})`,
            title: titleParts.join(' · '),
            onclick: () => onSelectHost?.(host),
          },
          icon(glyph, { size: 13, class: 'ds-rc-host-chip-icon' }),
          h('span', { class: 'ds-rc-host-dot', 'data-status': status, 'aria-hidden': 'true' }),
          h('span', { class: 'ds-rc-host-chip-label' }, host.label || hostId),
          h('span', { class: 'ds-rc-host-chip-status' }, statusLabel),
        ),
      );
    }
  }

  const addBtn = h(
    'button',
    {
      type: 'button',
      class: 'ds-button ds-rc-host-add',
      'data-action': 'add-host',
      'data-focus-key': 'host:add',
      onclick: () => onAddHost?.(),
    },
    icon('plus', { size: 14 }),
    'Add host',
  );

  bar.append(pills, addBtn);
  return bar;
}

const ADD_HOST_TABS = Object.freeze([
  Object.freeze({ id: 'pair', label: 'Pair Mac / Linux', glyph: 'key-round' }),
  Object.freeze({ id: 'ssh', label: 'SSH Host (No Tailscale)', glyph: 'terminal' }),
  Object.freeze({ id: 'cloud', label: 'Cloud Computer', glyph: 'cloud' }),
]);

function renderCommandBlock({ label, command, copyKey, copiedKey, onCopy }) {
  const isCopied = Boolean(copiedKey && copiedKey === copyKey);
  return h(
    'div',
    { class: 'ds-rc-cmd-wrap', 'data-cmd-key': copyKey },
    h(
      'div',
      { class: 'ds-rc-cmd-head' },
      h('span', { class: 'ds-rc-cmd-label' }, label),
      h(
        'button',
        {
          type: 'button',
          class: 'ds-button ds-rc-cmd-copy',
          'data-action': 'copy-command',
          'data-copy-key': copyKey,
          onclick: () => onCopy?.(command, copyKey),
        },
        icon(isCopied ? 'check' : 'copy', { size: 13 }),
        isCopied ? 'Copied' : 'Copy',
      ),
    ),
    h('pre', { class: 'ds-rc-cmd-box' }, h('code', {}, command)),
  );
}

/**
 * Renders the accessible `+ Add host` dialog with 3 keyboard-navigable tabs:
 * Pair Mac / Linux, SSH Host (No Tailscale), and Cloud Computer.
 */
export function renderAddHostDialog({
  state = {},
  initialTab = 'pair',
  sshDraft = { target: '', label: '', relayUrl: '' },
  cloudDraft = { label: '', region: 'us-central1', repoUrl: '' },
  copiedKey = '',
  cloudFormError = '',
  cloudBusy = false,
  hostActionBusyId = '',
  pairingPanel = null,
  onTabChange = null,
  onClose = null,
  onOpenPairing = null,
  onCopy = null,
  onSshDraftChange = null,
  onCloudDraftChange = null,
  onCreateCloudHost = null,
  onWakeCloudHost = null,
  onSleepCloudHost = null,
  onTerminateCloudHost = null,
  onRefreshCloudHosts = null,
} = {}) {
  const validTab = ADD_HOST_TABS.some(t => t.id === initialTab) ? initialTab : 'pair';
  const dialog = h('dialog', {
    class: 'ds-dialog ds-rc-add-host-dialog',
    'data-dialog': 'add-host',
    'aria-labelledby': 'rc-add-host-title',
  });

  const tabButtons = [];
  const tabPanels = new Map();

  function activateTab(tabId, { focus = false } = {}) {
    if (!ADD_HOST_TABS.some(t => t.id === tabId)) return;
    for (const btn of tabButtons) {
      const selected = btn.getAttribute('data-tab') === tabId;
      btn.setAttribute('aria-selected', String(selected));
      btn.setAttribute('tabindex', selected ? '0' : '-1');
      if (selected && focus) btn.focus?.();
    }
    for (const [id, panel] of tabPanels.entries()) {
      panel.hidden = id !== tabId;
    }
    onTabChange?.(tabId);
  }

  const tabList = h('div', {
    class: 'ds-tabs ds-rc-tabs',
    role: 'tablist',
    'aria-label': 'Add host options',
  });

  ADD_HOST_TABS.forEach((tab, index) => {
    const selected = tab.id === validTab;
    const btn = h(
      'button',
      {
        type: 'button',
        id: `rc-tab-${tab.id}`,
        class: 'ds-tab ds-rc-tab ds-rc-modal-tab',
        role: 'tab',
        'data-tab': tab.id,
        'aria-selected': String(selected),
        'aria-controls': `rc-panel-${tab.id}`,
        tabindex: selected ? '0' : '-1',
        onclick: () => activateTab(tab.id),
        onkeydown: event => {
          const key = event?.key;
          let nextIdx = -1;
          if (key === 'ArrowRight') nextIdx = (index + 1) % ADD_HOST_TABS.length;
          else if (key === 'ArrowLeft') nextIdx = (index - 1 + ADD_HOST_TABS.length) % ADD_HOST_TABS.length;
          else if (key === 'Home') nextIdx = 0;
          else if (key === 'End') nextIdx = ADD_HOST_TABS.length - 1;
          if (nextIdx >= 0) {
            event.preventDefault?.();
            activateTab(ADD_HOST_TABS[nextIdx].id, { focus: true });
          }
        },
      },
      icon(tab.glyph, { size: 14 }),
      tab.label,
    );
    tabButtons.push(btn);
    tabList.append(btn);
  });

  // Tab 1: Pair Mac / Linux
  const pairPanel = h(
    'section',
    {
      id: 'rc-panel-pair',
      class: 'ds-rc-tabpanel',
      role: 'tabpanel',
      'aria-labelledby': 'rc-tab-pair',
      hidden: validTab !== 'pair',
    },
    pairingPanel || h(
      'div',
      { class: 'ds-rc-pair-summary' },
      banner({
        tone: 'neutral',
        glyph: icon('shield-check', { size: 16 }),
        title: 'Pair a Mac or Linux host',
        description: 'End-to-end encrypted Noise IK pairing using a short-lived host code. Compare fingerprints before approving.',
        action: h(
          'button',
          {
            type: 'button',
            class: 'ds-button primary',
            'data-action': 'open-pairing-flow',
            onclick: () => onOpenPairing?.(),
          },
          icon('key-round', { size: 14 }),
          'Open pairing flow',
        ),
      }),
    ),
  );
  tabPanels.set('pair', pairPanel);

  // Tab 2: SSH Host (No Tailscale)
  const sshTargetInput = h('input', {
    id: 'rc-ssh-target',
    name: 'target',
    type: 'text',
    value: sshDraft.target || '',
    placeholder: 'ani@dev-box.example.com',
    autocomplete: 'off',
    'data-field': 'ssh-target',
  });
  sshTargetInput.value = sshDraft.target || '';
  const sshLabelInput = h('input', {
    id: 'rc-ssh-label',
    name: 'label',
    type: 'text',
    value: sshDraft.label || '',
    placeholder: 'dev-box-1',
    autocomplete: 'off',
    'data-field': 'ssh-label',
  });
  sshLabelInput.value = sshDraft.label || '';
  const sshRelayInput = h('input', {
    id: 'rc-ssh-relay',
    name: 'relayUrl',
    type: 'url',
    value: sshDraft.relayUrl || '',
    placeholder: 'wss://relay.example.com/ws',
    autocomplete: 'off',
    'data-field': 'ssh-relay',
  });
  sshRelayInput.value = sshDraft.relayUrl || '';
  const sshErrorEl = h('p', {
    id: 'rc-ssh-error',
    class: 'ds-field-error ds-rc-field-error',
    role: 'alert',
    hidden: true,
  });
  const sshOutputEl = h('div', { class: 'ds-rc-ssh-output' });

  function updateSshPreview() {
    const draft = {
      target: String(sshTargetInput.value || ''),
      label: String(sshLabelInput.value || ''),
      relayUrl: String(sshRelayInput.value || ''),
    };
    onSshDraftChange?.(draft);
    if (!draft.target.trim()) {
      sshTargetInput.removeAttribute('aria-invalid');
      sshTargetInput.removeAttribute('aria-describedby');
      sshErrorEl.hidden = true;
      sshErrorEl.textContent = '';
      sshOutputEl.replaceChildren(
        h('p', { class: 'ds-rc-inline-status' }, 'Enter user@host above to generate a shell-safe bootstrap command.'),
      );
      return;
    }
    const result = buildSshBootstrapCommand(draft);
    if (!result.ok) {
      sshTargetInput.setAttribute('aria-invalid', 'true');
      sshTargetInput.setAttribute('aria-describedby', 'rc-ssh-error');
      sshErrorEl.hidden = false;
      sshErrorEl.textContent = result.error;
      sshOutputEl.replaceChildren();
      return;
    }
    sshTargetInput.removeAttribute('aria-invalid');
    sshTargetInput.removeAttribute('aria-describedby');
    sshErrorEl.hidden = true;
    sshErrorEl.textContent = '';
    sshOutputEl.replaceChildren(
      renderCommandBlock({
        label: 'Bootstrap script (zero inbound ports)',
        command: result.command,
        copyKey: 'ssh-script',
        copiedKey,
        onCopy,
      }),
      renderCommandBlock({
        label: 'Or via engramd CLI',
        command: result.cliCommand,
        copyKey: 'ssh-cli',
        copiedKey,
        onCopy,
      }),
    );
  }

  sshTargetInput.addEventListener('input', updateSshPreview);
  sshLabelInput.addEventListener('input', updateSshPreview);
  sshRelayInput.addEventListener('input', updateSshPreview);
  updateSshPreview();

  const sshPanel = h(
    'section',
    {
      id: 'rc-panel-ssh',
      class: 'ds-rc-tabpanel',
      role: 'tabpanel',
      'aria-labelledby': 'rc-tab-ssh',
      hidden: validTab !== 'ssh',
    },
    banner({
      tone: 'neutral',
      glyph: icon('lock', { size: 16 }),
      title: 'Zero Tailscale required',
      description: 'Probes the remote machine over SSH and prints setup and pairing commands. No Tailscale or open inbound firewall ports needed.',
    }),
    h(
      'div',
      { class: 'ds-rc-field-grid' },
      h('label', { class: 'ds-field', for: 'rc-ssh-target' }, 'SSH target (user@host)', sshTargetInput),
      h('label', { class: 'ds-field', for: 'rc-ssh-label' }, 'Label (optional)', sshLabelInput),
    ),
    h('label', { class: 'ds-field', for: 'rc-ssh-relay' }, 'Connection URL (optional, wss://)', sshRelayInput),
    sshErrorEl,
    sshOutputEl,
  );
  tabPanels.set('ssh', sshPanel);

  // Tab 3: Cloud Computer
  const cloudLabelInput = h('input', {
    id: 'rc-cloud-label',
    name: 'label',
    type: 'text',
    value: cloudDraft.label || '',
    placeholder: 'Build box',
    required: true,
    autocomplete: 'off',
    'data-field': 'cloud-label',
  });
  cloudLabelInput.value = cloudDraft.label || '';
  const regionSelect = h(
    'select',
    { id: 'rc-cloud-region', name: 'region', 'data-field': 'cloud-region' },
    ...CLOUD_HOST_REGIONS.map(reg => {
      const opt = h('option', { value: reg }, reg);
      if (reg === (cloudDraft.region || 'us-central1')) opt.setAttribute('selected', '');
      return opt;
    }),
  );
  regionSelect.value = cloudDraft.region || 'us-central1';
  const cloudRepoInput = h('input', {
    id: 'rc-cloud-repo',
    name: 'repoUrl',
    type: 'url',
    value: cloudDraft.repoUrl || '',
    placeholder: 'https://github.com/org/repo',
    autocomplete: 'off',
    'data-field': 'cloud-repo',
  });
  cloudRepoInput.value = cloudDraft.repoUrl || '';
  const cloudErrorEl = h('p', {
    id: 'rc-cloud-error',
    class: 'ds-field-error ds-rc-field-error',
    role: 'alert',
    hidden: !cloudFormError,
  }, cloudFormError || '');

  const syncCloudDraft = () => {
    onCloudDraftChange?.({
      label: String(cloudLabelInput.value || ''),
      region: String(regionSelect.value || 'us-central1'),
      repoUrl: String(cloudRepoInput.value || ''),
    });
  };
  cloudLabelInput.addEventListener('input', syncCloudDraft);
  regionSelect.addEventListener('change', syncCloudDraft);
  cloudRepoInput.addEventListener('input', syncCloudDraft);

  const cloudForm = h(
    'form',
    {
      class: 'ds-rc-dialog-form',
      'data-form': 'create-cloud-host',
      onsubmit: event => {
        event.preventDefault();
        const label = String(cloudLabelInput.value || '').trim();
        const region = String(regionSelect.value || 'us-central1').trim();
        const repoUrl = String(cloudRepoInput.value || '').trim();
        if (!label) {
          cloudErrorEl.hidden = false;
          cloudErrorEl.textContent = 'Host label is required.';
          cloudLabelInput.setAttribute('aria-invalid', 'true');
          return;
        }
        const repoCheck = validateCloudRepoUrl(repoUrl);
        if (!repoCheck.ok) {
          cloudErrorEl.hidden = false;
          cloudErrorEl.textContent = repoCheck.error;
          cloudRepoInput.setAttribute('aria-invalid', 'true');
          return;
        }
        cloudErrorEl.hidden = true;
        cloudErrorEl.textContent = '';
        cloudLabelInput.removeAttribute('aria-invalid');
        cloudRepoInput.removeAttribute('aria-invalid');
        onCreateCloudHost?.({
          label,
          provider: 'cloudrun',
          region,
          repoUrl: repoCheck.repoUrl || '',
        });
      },
    },
    h(
      'div',
      { class: 'ds-rc-field-grid' },
      h('label', { class: 'ds-field', for: 'rc-cloud-label' }, 'Host label', cloudLabelInput),
      h('label', { class: 'ds-field', for: 'rc-cloud-region' }, 'Region', regionSelect),
    ),
    h('label', { class: 'ds-field', for: 'rc-cloud-repo' }, 'Repository URL (optional, https://)', cloudRepoInput),
    cloudErrorEl,
    h(
      'div',
      { class: 'ds-rc-dialog-actions' },
      h(
        'button',
        {
          type: 'submit',
          class: 'ds-button primary',
          'data-action': 'create-cloud-host',
          disabled: cloudBusy,
        },
        icon('plus', { size: 14 }),
        cloudBusy ? 'Creating…' : 'Create cloud host',
      ),
    ),
  );

  const cloudNodes = [];
  if (!state.cloudRunnerConfigured) {
    cloudNodes.push(
      banner({
        tone: 'warning',
        glyph: icon('info', { size: 16 }),
        title: 'Cloud runner not configured',
        description: 'New cloud hosts are registered in stopped state until ENGRAM_CLOUD_HOST_RUNNER_URL is configured. Run the Docker command below to start a host manually.',
      }),
    );
  }
  if (state.cloudInstructions) {
    cloudNodes.push(
      renderCommandBlock({
        label: 'Manual fallback command',
        command: state.cloudInstructions,
        copyKey: 'cloud-instructions',
        copiedKey,
        onCopy,
      }),
    );
  }
  cloudNodes.push(cloudForm);

  const listHeader = h(
    'div',
    { class: 'ds-rc-cloud-list-head' },
    h('h3', { class: 'ds-rc-card-title' }, 'Registered cloud & SSH hosts'),
    h(
      'button',
      {
        type: 'button',
        class: 'ds-button',
        'data-action': 'refresh-cloud-hosts',
        disabled: Boolean(state.cloudHostsLoading),
        onclick: () => onRefreshCloudHosts?.(),
      },
      icon('refresh-cw', { size: 13, class: state.cloudHostsLoading ? 'ds-spin' : '' }),
      'Refresh',
    ),
  );
  cloudNodes.push(listHeader);

  if (state.cloudHostsError) {
    cloudNodes.push(
      banner({
        tone: 'danger',
        glyph: icon('circle-alert', { size: 16 }),
        title: 'Could not load cloud hosts',
        description: state.cloudHostsError,
        action: h(
          'button',
          {
            type: 'button',
            class: 'ds-button',
            onclick: () => onRefreshCloudHosts?.(),
          },
          'Retry',
        ),
      }),
    );
  }

  const cloudHosts = Array.isArray(state.cloudHosts) ? state.cloudHosts : [];
  if (state.cloudHostsLoading && cloudHosts.length === 0) {
    cloudNodes.push(pixelLoader({ variant: 'orbit', label: 'Loading registered hosts…' }));
  } else if (cloudHosts.length === 0 && !state.cloudHostsError) {
    cloudNodes.push(
      emptyState({
        glyph: icon('cloud', { size: 20 }),
        title: 'No cloud hosts yet',
        description: 'Create a cloud computer above or bootstrap an SSH host.',
        variant: 'dashed',
      }),
    );
  } else if (cloudHosts.length > 0) {
    const hostList = h('ul', { class: 'ds-rc-cloud-list', 'aria-label': 'Registered cloud and SSH hosts' });
    for (const host of cloudHosts) {
      const prov = hostProviderMeta(host.provider) || hostProviderMeta('linux');
      const st = cloudHostStatusMeta(host.status);
      const isBusy = Boolean(hostActionBusyId && hostActionBusyId === host.id);
      const canWake = host.status === 'stopped' || host.status === 'sleeping' || host.status === 'error';
      const canSleep = host.status === 'running';
      const metaParts = [prov?.shortLabel, host.region, host.provisioningMode === 'manual_docker' ? 'Manual Docker' : host.provisioningMode === 'manual_ssh' ? 'Manual SSH' : ''].filter(Boolean);

      hostList.append(
        h(
          'li',
          { class: 'ds-rc-cloud-card', 'data-cloud-host-id': host.id, 'data-status': host.status },
          h(
            'div',
            { class: 'ds-rc-cloud-head' },
            h(
              'span',
              { class: 'ds-rc-card-title' },
              icon(prov?.glyph || 'terminal', { size: 15 }),
              host.label,
            ),
            pill(st.label, { tone: st.tone }),
          ),
          metaParts.length > 0 ? h('p', { class: 'ds-rc-cloud-meta' }, metaParts.join(' · ')) : null,
          host.repoUrl ? h('p', { class: 'ds-rc-cloud-meta' }, host.repoUrl) : null,
          host.message ? h('p', { class: 'ds-rc-inline-status' }, host.message) : null,
          host.instructions && host.status !== 'running'
            ? renderCommandBlock({
                label: 'Fallback instructions',
                command: host.instructions,
                copyKey: `host-cmd-${host.id}`,
                copiedKey,
                onCopy,
              })
            : null,
          h(
            'div',
            { class: 'ds-rc-cloud-actions' },
            canWake
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'ds-button',
                    'data-action': 'wake-cloud-host',
                    'data-host-id': host.id,
                    disabled: isBusy,
                    onclick: () => onWakeCloudHost?.(host.id),
                  },
                  icon('play', { size: 13 }),
                  'Wake',
                )
              : null,
            canSleep
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'ds-button',
                    'data-action': 'sleep-cloud-host',
                    'data-host-id': host.id,
                    disabled: isBusy,
                    onclick: () => onSleepCloudHost?.(host.id),
                  },
                  icon('pause', { size: 13 }),
                  'Sleep',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                class: 'ds-button text',
                'data-variant': 'danger',
                'data-action': 'terminate-cloud-host',
                'data-host-id': host.id,
                disabled: isBusy,
                onclick: () => onTerminateCloudHost?.(host.id),
              },
              icon('trash-2', { size: 13 }),
              'Terminate',
            ),
          ),
        ),
      );
    }
    cloudNodes.push(hostList);
  }

  const cloudPanel = h(
    'section',
    {
      id: 'rc-panel-cloud',
      class: 'ds-rc-tabpanel',
      role: 'tabpanel',
      'aria-labelledby': 'rc-tab-cloud',
      hidden: validTab !== 'cloud',
    },
    ...cloudNodes,
  );
  tabPanels.set('cloud', cloudPanel);

  dialog.append(
    h(
      'div',
      { class: 'ds-rc-add-host-head' },
      h(
        'div',
        { class: 'ds-heading-group' },
        h('h2', { id: 'rc-add-host-title' }, 'Add host'),
        h('p', {}, 'Pair a local machine, bootstrap an SSH box without Tailscale, or manage cloud computers.'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ds-icon-button',
          'aria-label': 'Close add host dialog',
          onclick: () => {
            dialog.close?.();
            onClose?.();
          },
        },
        icon('x', { size: 16 }),
      ),
    ),
    tabList,
    pairPanel,
    sshPanel,
    cloudPanel,
  );

  return dialog;
}

function handoffHostKindLabel(host) {
  if (host?.hostKind === 'cloud' || host?.provider === 'cloudrun') return 'Cloud Computer';
  return 'Always-on host';
}

/**
 * Renders the accessible `+ New session` dialog with agent picker, repo picker,
 * live-validated custom path toggle, optional initial instruction (sent via steer),
 * loading state, and inline error banner.
 */
export function renderNewSessionDialog({
  state = {},
  draft = { agentId: '', repoId: '', useCustomPath: false, customPath: '', initialPrompt: '' },
  localError = '',
  onDraftChange = null,
  onSubmit = null,
  onRefreshCatalog = null,
  onClose = null,
} = {}) {
  const catalog = state.hostCatalog || null;
  const agents = Array.isArray(catalog?.agents) ? catalog.agents : [];
  const repos = Array.isArray(catalog?.repos) ? catalog.repos : [];
  const home = inferHomeFromCatalog(catalog);
  const spawnState = state.spawnState || { phase: 'idle', error: '' };
  const isStarting = spawnState.phase === 'starting';
  const defaultAgent = agents.find(a => a.installed)?.id || agents[0]?.id || '';
  const selectedAgent = draft.agentId && agents.some(a => a.id === draft.agentId) ? draft.agentId : defaultAgent;
  const useCustomPath = Boolean(draft.useCustomPath || repos.length === 0);
  const defaultRepo = repos[0]?.id || '';
  const selectedRepo = draft.repoId && repos.some(r => r.id === draft.repoId) ? draft.repoId : defaultRepo;
  const errorText = localError || (spawnState.phase === 'failed' ? spawnState.error : '');

  const dialog = h('dialog', {
    class: 'ds-dialog ds-rc-new-session-dialog',
    'data-dialog': 'new-session',
    'aria-labelledby': 'rc-new-session-title',
  });

  const agentSelect = h(
    'select',
    {
      id: 'rc-spawn-agent',
      name: 'agentId',
      'data-field': 'spawn-agent',
      disabled: isStarting || agents.every(a => !a.installed),
    },
    ...(agents.length > 0
      ? agents.map(agent => {
          const opt = h(
            'option',
            { value: agent.id, disabled: !agent.installed },
            agent.installed ? agent.label : `${agent.label} (Not installed)`,
          );
          if (agent.id === selectedAgent) opt.setAttribute('selected', '');
          return opt;
        })
      : [h('option', { value: '' }, 'No agents reported by host')]),
  );
  agentSelect.value = selectedAgent;

  const repoSelect = h(
    'select',
    {
      id: 'rc-spawn-repo',
      name: 'repoId',
      'data-field': 'spawn-repo',
      disabled: isStarting || repos.length === 0,
    },
    ...(repos.length > 0
      ? repos.map(repo => {
          const opt = h('option', { value: repo.id }, `${repo.name} — ${repo.path}`);
          if (repo.id === selectedRepo) opt.setAttribute('selected', '');
          return opt;
        })
      : [h('option', { value: '' }, 'No recent repositories')]),
  );
  repoSelect.value = selectedRepo;

  const customToggle = h('input', {
    id: 'rc-spawn-custom-toggle',
    type: 'checkbox',
    'data-action': 'toggle-custom-path',
    'data-field': 'spawn-custom-toggle',
    disabled: isStarting || repos.length === 0,
  });
  customToggle.checked = useCustomPath;

  const customPathInput = h('input', {
    id: 'rc-spawn-custom-path',
    name: 'customPath',
    type: 'text',
    value: draft.customPath || '',
    placeholder: home ? `${home}/repos/project` : '/Users/you/repos/project',
    autocomplete: 'off',
    'data-field': 'spawn-custom-path',
    disabled: isStarting,
  });
  customPathInput.value = draft.customPath || '';

  const customPathError = h('p', {
    id: 'rc-spawn-custom-path-error',
    class: 'ds-field-error ds-rc-field-error',
    role: 'alert',
    hidden: true,
  });

  const repoField = h('label', { class: 'ds-field', for: 'rc-spawn-repo', hidden: useCustomPath }, 'Repository', repoSelect);
  const customPathField = h(
    'div',
    { class: 'ds-rc-custom-path-group', hidden: !useCustomPath },
    h('label', { class: 'ds-field', for: 'rc-spawn-custom-path' }, 'Folder path', customPathInput),
    customPathError,
  );

  const promptInput = h('textarea', {
    id: 'rc-spawn-prompt',
    name: 'initialPrompt',
    rows: 3,
    placeholder: 'Optional first instruction (sent after session starts)…',
    'data-field': 'spawn-prompt',
    disabled: isStarting,
  });
  promptInput.value = draft.initialPrompt || '';

  const submitBtn = h(
    'button',
    {
      type: 'submit',
      class: 'ds-button primary',
      'data-action': 'submit-new-session',
      disabled: isStarting || !selectedAgent,
    },
    icon(isStarting ? 'loader-circle' : 'plus', { size: 14, class: isStarting ? 'ds-spin' : '' }),
    isStarting ? 'Starting…' : 'Start session',
  );

  function syncDraft() {
    onDraftChange?.({
      agentId: String(agentSelect.value || ''),
      repoId: String(repoSelect.value || ''),
      useCustomPath: Boolean(customToggle.checked),
      customPath: String(customPathInput.value || ''),
      initialPrompt: String(promptInput.value || ''),
    });
  }

  function updatePathValidation() {
    const activeCustom = Boolean(customToggle.checked);
    repoField.hidden = activeCustom;
    customPathField.hidden = !activeCustom;
    if (!activeCustom) {
      customPathInput.removeAttribute('aria-invalid');
      customPathInput.removeAttribute('aria-describedby');
      customPathError.hidden = true;
      customPathError.textContent = '';
      submitBtn.disabled = isStarting || !agentSelect.value || repos.length === 0;
      return true;
    }
    const raw = String(customPathInput.value || '');
    if (!raw.trim()) {
      customPathInput.removeAttribute('aria-invalid');
      customPathInput.removeAttribute('aria-describedby');
      customPathError.hidden = true;
      customPathError.textContent = '';
      submitBtn.disabled = true;
      return false;
    }
    const check = validateCustomSpawnPath(raw, home);
    if (!check.ok) {
      customPathInput.setAttribute('aria-invalid', 'true');
      customPathInput.setAttribute('aria-describedby', 'rc-spawn-custom-path-error');
      customPathError.hidden = false;
      customPathError.textContent = check.error;
      submitBtn.disabled = true;
      return false;
    }
    customPathInput.removeAttribute('aria-invalid');
    customPathInput.removeAttribute('aria-describedby');
    customPathError.hidden = true;
    customPathError.textContent = '';
    submitBtn.disabled = isStarting || !agentSelect.value;
    return true;
  }

  agentSelect.addEventListener('change', () => {
    syncDraft();
    updatePathValidation();
  });
  repoSelect.addEventListener('change', syncDraft);
  customToggle.addEventListener('change', () => {
    syncDraft();
    updatePathValidation();
  });
  customPathInput.addEventListener('input', () => {
    syncDraft();
    updatePathValidation();
  });
  promptInput.addEventListener('input', syncDraft);
  updatePathValidation();

  const errorBanner = errorText
    ? banner({
        tone: 'danger',
        glyph: icon('circle-alert', { size: 16 }),
        title: 'Could not start session',
        description: errorText,
      })
    : null;

  const form = h(
    'form',
    {
      class: 'ds-rc-dialog-form',
      'data-form': 'new-session',
      onsubmit: event => {
        event.preventDefault();
        if (isStarting) return;
        const agentId = String(agentSelect.value || '').trim();
        if (!agentId) return;
        const activeCustom = Boolean(customToggle.checked);
        let cwd = '';
        let repoId = null;
        if (activeCustom) {
          const check = validateCustomSpawnPath(String(customPathInput.value || ''), home);
          if (!check.ok) {
            customPathInput.setAttribute('aria-invalid', 'true');
            customPathInput.setAttribute('aria-describedby', 'rc-spawn-custom-path-error');
            customPathError.hidden = false;
            customPathError.textContent = check.error;
            submitBtn.disabled = true;
            return;
          }
          cwd = check.path;
        } else {
          const repo = repos.find(r => r.id === String(repoSelect.value || ''));
          if (!repo) return;
          cwd = repo.path;
          repoId = repo.id;
        }
        onSubmit?.({
          agentId,
          cwd,
          repoId,
          initialPrompt: String(promptInput.value || '').trim(),
        });
      },
    },
    errorBanner,
    h('label', { class: 'ds-field', for: 'rc-spawn-agent' }, 'Agent', agentSelect),
    h(
      'label',
      { class: 'ds-rc-toggle-row', for: 'rc-spawn-custom-toggle' },
      customToggle,
      h('span', {}, 'Use custom folder path'),
    ),
    repoField,
    customPathField,
    h(
      'label',
      { class: 'ds-field', for: 'rc-spawn-prompt' },
      'Initial instruction (optional)',
      promptInput,
      h('span', { class: 'ds-rc-inline-status' }, 'Delivered via steering after the session starts — never passed in argv.'),
    ),
    h(
      'div',
      { class: 'ds-rc-dialog-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'ds-button',
          'data-action': 'refresh-catalog',
          disabled: isStarting,
          onclick: () => onRefreshCatalog?.(),
        },
        icon('refresh-cw', { size: 13 }),
        'Refresh catalog',
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ds-button',
          onclick: () => {
            dialog.close?.();
            onClose?.();
          },
        },
        'Cancel',
      ),
      submitBtn,
    ),
  );

  dialog.append(
    h(
      'div',
      { class: 'ds-rc-dialog-head' },
      h(
        'div',
        { class: 'ds-heading-group' },
        h('h2', { id: 'rc-new-session-title' }, 'New session'),
        h('p', {}, catalog?.host ? `Start an installed agent on ${catalog.host}.` : 'Start an installed agent on the connected host.'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ds-icon-button',
          'aria-label': 'Close new session dialog',
          onclick: () => {
            dialog.close?.();
            onClose?.();
          },
        },
        icon('x', { size: 16 }),
      ),
    ),
    form,
  );

  return dialog;
}

/**
 * Renders the compact target-host handoff dialog (`Always-on host` / `Cloud Computer`).
 */
export function renderHandoffDialog({
  session = null,
  hosts = [],
  activeHostId = null,
  selectedTargetId = '',
  busy = false,
  getBusy = null,
  error = '',
  mode = null,
  onSelectTarget = null,
  onSubmit = null,
  onClose = null,
} = {}) {
  const isBusy = () => Boolean(typeof getBusy === 'function' ? getBusy() : busy);
  const candidates = (Array.isArray(hosts) ? hosts : []).filter(host => {
    if (!host?.id) return false;
    if (activeHostId && (
      String(host.id).toLowerCase() === String(activeHostId).toLowerCase()
      || (host.hostId && String(host.hostId).toLowerCase() === String(activeHostId).toLowerCase())
    )) return false;
    return true;
  });
  const list = candidates.length > 0 ? candidates : (Array.isArray(hosts) ? hosts : []);
  const canonicalIdOf = host => (typeof host?.hostId === 'string' && host.hostId.trim()) ? host.hostId.trim() : '';
  const initialOption = (selectedTargetId && list.find(h => (canonicalIdOf(h) || h.id) === selectedTargetId || h.id === selectedTargetId))
    || list.find(h => Boolean(canonicalIdOf(h)))
    || list[0]
    || null;
  const initialTarget = initialOption ? (canonicalIdOf(initialOption) || initialOption.id) : '';
  const isDemo = Boolean(session?.example || mode === 'demo_preview');
  const isMetadataOnly = !isDemo && mode === 'metadata_only';

  const dialog = h('dialog', {
    class: 'ds-dialog ds-rc-handoff-dialog',
    'data-dialog': 'handoff',
    'aria-labelledby': 'rc-handoff-title',
  });
  dialog.addEventListener('close', () => {
    dialog.remove?.();
  });

  let currentTarget = initialTarget;
  const currentBusy = isBusy();
  const submitLabel = currentBusy
    ? 'Transferring…'
    : isDemo
      ? 'Preview hand off'
      : isMetadataOnly
        ? 'Create metadata handoff'
        : 'Hand off';
  const submitBtn = h(
    'button',
    {
      type: 'submit',
      class: 'ds-button primary',
      'data-action': 'confirm-handoff',
      disabled: currentBusy || !currentTarget,
    },
    icon(currentBusy ? 'loader-circle' : 'route', { size: 14, class: currentBusy ? 'ds-spin' : '' }),
    submitLabel,
  );

  const options = h(
    'div',
    { class: 'ds-rc-handoff-list', role: 'radiogroup', 'aria-label': 'Target host' },
    ...list.map(host => {
      const kindLabel = handoffHostKindLabel(host);
      const targetValue = canonicalIdOf(host);
      const missingHostId = !isDemo && !targetValue;
      const optionValue = targetValue || host.id;
      const isChecked = optionValue === currentTarget && !missingHostId;
      const radio = h('input', {
        type: 'radio',
        name: 'handoffTarget',
        value: optionValue,
        'data-field': 'handoff-target',
        'data-host-id': host.id,
        'data-canonical-host-id': targetValue,
        disabled: currentBusy || missingHostId,
      });
      radio.checked = isChecked;
      radio.addEventListener('change', () => {
        if (radio.checked) {
          currentTarget = optionValue;
          submitBtn.disabled = isBusy() || !currentTarget;
          onSelectTarget?.(optionValue);
        }
      });
      const statusInfo = cloudHostStatusMeta(host.status);
      const metaParts = [kindLabel, host.region, missingHostId ? 'Missing host ID — re-pair host' : ''].filter(Boolean);
      return h(
        'label',
        { class: 'ds-rc-handoff-option', 'data-host-id': host.id },
        radio,
        icon(host.glyph || (host.hostKind === 'cloud' ? 'cloud' : 'terminal'), { size: 15 }),
        h(
          'span',
          { class: 'ds-rc-handoff-copy' },
          h('strong', {}, host.label || host.id),
          h('span', { class: 'ds-rc-handoff-meta' }, metaParts.join(' · ')),
        ),
        pill(host.statusLabel || statusInfo.label, { tone: statusInfo.tone }),
      );
    }),
  );

  const form = h(
    'form',
    {
      class: 'ds-rc-dialog-form',
      'data-form': 'handoff-session',
      onsubmit: event => {
        event.preventDefault();
        if (isBusy() || !currentTarget) return;
        onSubmit?.(currentTarget);
      },
    },
    error
      ? banner({
          tone: 'danger',
          glyph: icon('circle-alert', { size: 16 }),
          title: 'Handoff failed',
          description: error,
        })
      : null,
    isMetadataOnly
      ? banner({
          tone: 'neutral',
          glyph: icon('info', { size: 16 }),
          title: 'Metadata-only handoff',
          description: 'No live host connection is active. This creates a metadata record without transferring uncommitted git patches or running processes.',
        })
      : isDemo
        ? banner({
            tone: 'neutral',
            glyph: icon('info', { size: 16 }),
            title: 'Preview only',
            description: 'Demo sessions never send a live handoff request.',
          })
        : null,
    options,
    h(
      'div',
      { class: 'ds-rc-dialog-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'ds-button',
          onclick: () => {
            dialog.close?.();
            dialog.remove?.();
            onClose?.();
          },
        },
        'Cancel',
      ),
      submitBtn,
    ),
  );

  const descriptionText = isDemo
    ? `Preview moving ${session?.label || 'this example session'} locally without changing your account.`
    : isMetadataOnly
      ? `Queue a metadata-only handoff record for ${session?.label || 'this session'}.`
      : session
        ? `Move ${session.label} to another host with its git state and context.`
        : 'Choose a target host.';

  dialog.append(
    h(
      'div',
      { class: 'ds-rc-dialog-head' },
      h(
        'div',
        { class: 'ds-heading-group' },
        h('h2', { id: 'rc-handoff-title' }, 'Hand off session'),
        h('p', {}, descriptionText),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ds-icon-button',
          'aria-label': 'Close handoff dialog',
          onclick: () => {
            dialog.close?.();
            dialog.remove?.();
            onClose?.();
          },
        },
        icon('x', { size: 16 }),
      ),
    ),
    form,
  );

  return dialog;
}

/**
 * Renders the active handoff status banner (`Transferring…` / `Running on <host>` / error).
 */
export function renderHandoffStatusBanner(handoffState, hosts = [], { onSwitchHost = null } = {}) {
  if (!handoffState || !handoffState.phase || handoffState.phase === 'idle') return null;
  const targetHost = (Array.isArray(hosts) ? hosts : []).find(
    h => handoffState.targetHostId && (
      (h?.hostId && String(h.hostId).toLowerCase() === String(handoffState.targetHostId).toLowerCase())
      || (h?.id && String(h.id).toLowerCase() === String(handoffState.targetHostId).toLowerCase())
    ),
  ) || null;
  const hostLabel = targetHost?.label || handoffState.targetHostLabel || handoffState.targetHostId || 'target host';
  const modeNote = handoffState.exampleOnly || handoffState.mode === 'demo_preview'
    ? ' (preview only)'
    : handoffState.mode === 'metadata_only'
      ? ' (metadata only)'
      : '';

  if (handoffState.phase === 'transferring') {
    return banner({
      tone: 'neutral',
      className: 'ds-rc-handoff-banner',
      glyph: icon('refresh-cw', { size: 16, class: 'ds-spin' }),
      title: `Transferring…${modeNote}`,
      description: `Moving session to ${hostLabel}.`,
    });
  }
  if (handoffState.phase === 'running') {
    const description = handoffState.exampleOnly || handoffState.mode === 'demo_preview'
      ? 'Local preview complete — no live handoff request was sent.'
      : handoffState.mode === 'metadata_only'
        ? 'Metadata handoff is active on the target host (no live git patch or process transfer).'
        : 'Session handoff is ready on the target host.';
    return banner({
      tone: 'success',
      className: 'ds-rc-handoff-banner',
      glyph: icon('circle-check', { size: 16 }),
      title: `Running on ${hostLabel}${modeNote}`,
      description,
      action: handoffState.exampleOnly || handoffState.mode === 'demo_preview'
        ? null
        : h(
            'button',
            {
              type: 'button',
              class: 'ds-button',
              'data-action': 'handoff-switch-host',
              'data-target-host-id': handoffState.targetHostId || '',
              onclick: () => onSwitchHost?.(targetHost || { id: handoffState.targetHostId, label: hostLabel }),
            },
            icon('arrow-right', { size: 13 }),
            'Switch host',
          ),
    });
  }
  return banner({
    tone: 'danger',
    className: 'ds-rc-handoff-banner',
    glyph: icon('circle-alert', { size: 16 }),
    title: 'Handoff failed',
    description: handoffState.error || `Could not move session to ${hostLabel}.`,
  });
}

export function renderSessionStrip(sessions, activeId, metrics, { onSelect } = {}) {
  const strip = h('section', { class: 'ds-rc-strip', 'aria-label': 'Connected agent sessions' });
  const list = h('div', { class: 'ds-rc-sessions', role: 'group', 'aria-label': 'Select session' });

  const sessionRank = s => {
    if ((s.gates || []).some(g => g.state === 'pending')) return 0;
    if (s.tier === 'LivePty') return 1;
    if (s.tier === 'NativeRpc') return 2;
    return 3;
  };
  const ordered = [...sessions]
    .map((s, idx) => ({ s, idx }))
    .sort((a, b) => (sessionRank(a.s) - sessionRank(b.s)) || (a.idx - b.idx))
    .map(item => item.s);

  const counts = new Map();
  const titleFor = s => s.repo ? (s.label + ' · ' + s.repo) : s.label;
  for (const s of ordered) counts.set(titleFor(s), (counts.get(titleFor(s)) || 0) + 1);

  for (const session of ordered) {
    const title = titleFor(session);
    const identify = counts.get(title) > 1;
    const tier = tierMeta(session.tier);
    const st = statusMeta(session.status);
    const visual = agentVisual(session.agent);
    const mark = identityMark(visualIcon(visual, { size: 18 }), {
      size: 'md',
      presence: st.presence,
      label: session.agent && session.agent !== 'other' ? visual.label : session.label,
    });
    const pendingCount = (session.gates || []).filter(g => g.state === 'pending').length;
    const chip = h(
      'button',
      {
        type: 'button',
        class: 'ds-rc-session-chip',
        'data-session-id': session.id,
        'data-tier': tier.id,
        'data-focus-key': `session:${session.id}`,
        title: session.repo ? `${session.label} · ${session.repo}` : session.label,
        'aria-pressed': String(session.id === activeId),
        onclick: () => onSelect?.(session.id),
      },
      mark,
      h(
        'span',
        { class: 'ds-rc-session-copy' },
        h(
          'span',
          { class: 'ds-rc-session-title' },
          h('span', { class: 'ds-rc-session-name' }, session.label),
          identify ? h('code', {}, session.id.slice(-8)) : null,
          pendingCount > 0 ? pill(`${pendingCount} gate${pendingCount === 1 ? '' : 's'}`, { tone: 'warning' }) : null,
          session.example ? pill('Example', { tone: 'neutral' }) : null,
        ),
        session.repo && !session.example ? h('span', { class: 'ds-rc-session-meta' }, session.repo) : null,
        h(
          'span',
          { class: 'ds-rc-session-meta' },
          icon(st.glyph, { size: 12, class: st.state === 'running' ? 'ds-spin' : '' }),
          st.label,
          pill(tier.label, { tone: tier.tone }),
        ),
        (session.liveActivity && ['working', 'running', 'generating', 'thinking', 'running_tool', 'responding'].includes(session.liveActivity.phase))
          ? activityLoader(session.liveActivity.detail || session.liveActivity.latestFeed || 'Working…', { className: 'ds-rc-chip-loader' })
          : (session.liveActivity?.latestFeed
              ? h('span', { class: 'ds-rc-session-feed' }, session.liveActivity.latestFeed)
              : null),
      ),
    );
    list.append(chip);
  }

  strip.append(list);
  // The hub does not send fan-out measurements. Keep sample metrics in the preview.
  if (!metrics) return strip;
  const fanOut = h(
    'aside',
    { class: 'ds-rc-fanout', 'aria-label': 'Parallel agent capacity' },
    h('span', { class: 'ds-rc-fanout-label' }, 'Max parallel agents'),
    h('strong', { class: 'ds-rc-fanout-value', 'data-fanout-value': 'true' }, formatFanOutValue(metrics)),
    h('span', { class: 'ds-rc-fanout-note' }, formatReplyMs(metrics?.meanInteractionMs)),
  );

  strip.append(fanOut);
  return strip;
}

function renderGateSummary(gate) {
  const raw = String(gate?.summary || '').trim();
  if (!raw) {
    return h('pre', { class: 'ds-rc-gate-cmd' }, 'No command summary supplied.');
  }
  const sepIdx = raw.indexOf(' · ');
  let prefix = '';
  let body = raw;
  if (sepIdx > 0 && sepIdx <= 32) {
    const candidatePrefix = raw.slice(0, sepIdx).trim();
    const candidateBody = raw.slice(sepIdx + 3).trim();
    if (candidatePrefix && candidateBody && !candidatePrefix.includes('\n')) {
      prefix = candidatePrefix;
      body = candidateBody;
    }
  }
  const lowerPrefix = prefix.toLowerCase();
  const isCodePrefix = ['bash', 'shell', 'terminal', 'exec', 'command', 'run_command'].includes(lowerPrefix);
  const isShellLine = body.trimStart().startsWith('$ ');
  const isStopNote = lowerPrefix === 'stop';
  const hasProseMarkdown = /(^|\n)\s{0,3}(#{1,4}\s+|[-*+]\s+|>\s+)|\*\*[^*]+\*\*|`[^`]+`/.test(body);
  const shouldRenderMarkdown = !isCodePrefix && !isShellLine && (gate?.kind === 'Question' || isStopNote || hasProseMarkdown);
  if (shouldRenderMarkdown) {
    return renderRichText(isStopNote ? body : raw, {
      compact: true,
      allowDiff: true,
      structuredKv: true,
      className: 'ds-rc-gate-prose',
    });
  }
  return h('pre', { class: 'ds-rc-gate-cmd' }, raw);
}

export function renderDecisionGateCard(gate, { onDecide, onClearTaint, disabled = false, sessionId = '' } = {}) {
  const digestPrefix = formatDigestPrefix(gate.operation_digest, 12);
  const state = gate.state || 'pending';
  const taintBits = Number(gate.taint) || 0;
  const card = h(
    'article',
    {
      class: 'ds-rc-card',
      'data-kind': 'gate',
      'data-gate-id': gate.gate_id,
      'data-state': state,
      'aria-label': `Decision gate: ${gate.kind || 'Approval'}`,
    },
    h(
      'header',
      { class: 'ds-rc-card-head' },
      h(
        'span',
        { class: 'ds-rc-card-title' },
        icon(state === 'approved' ? 'circle-check' : state === 'denied' ? 'circle-x' : 'shield-check', { size: 15 }),
        `Decision gate · ${gate.kind || 'Approval'}`,
        gate.example ? pill('Example', { tone: 'neutral' }) : null,
      ),
      pill(
        state === 'pending'
          ? 'Pending'
          : state === 'submitting'
            ? 'Confirming…'
            : state === 'approved'
              ? 'Approved'
              : state === 'denied'
                ? 'Denied'
                : state === 'replied'
                  ? 'Replied'
                  : 'Expired',
        { tone: state === 'pending' ? 'warning' : state === 'approved' ? 'accent' : state === 'denied' ? 'danger' : 'neutral' },
      ),
    ),
    taintBits !== 0
      ? taintBanner({
          flags: taintBits,
          onClear: state === 'pending' && typeof onClearTaint === 'function'
            ? () => onClearTaint(gate.gate_id)
            : null,
        })
      : null,
    renderGateSummary(gate),
    h(
      'div',
      { class: 'ds-rc-gate-meta' },
      digestPrefix
        ? h('span', {}, 'SHA-256: ', h('code', { class: 'ds-rc-gate-digest', 'data-digest-prefix': digestPrefix }, digestPrefix))
        : null,
      gate.repo ? h('span', {}, `Repo: ${gate.repo}`) : null,
      gate.signed ? h('span', {}, `Signed (${gate.signatureAlg || 'WebCrypto'})`) : null,
    ),
  );

  if (state === 'pending') {
    const actions = h('div', { class: 'ds-rc-gate-actions' });
    const approveBtn = h(
      'button',
      {
        type: 'button',
        class: 'ds-button primary ds-rc-gate-approve',
        'data-action': 'approve',
        'data-focus-key': `approve:${sessionId}:${gate.gate_id}`,
        disabled,
        onclick: () => onDecide?.(gate.gate_id, 'Approve'),
      },
      'Approve once',
    );
    const denyBtn = h(
      'button',
      {
        type: 'button',
        class: 'ds-button text ds-rc-gate-deny',
        'data-variant': 'danger',
        'data-action': 'deny',
        'data-focus-key': `deny:${sessionId}:${gate.gate_id}`,
        disabled,
        onclick: () => onDecide?.(gate.gate_id, 'Deny'),
      },
      'Deny',
    );
    actions.append(denyBtn);
    if (gate.kind !== 'Question') {
      actions.append(approveBtn);
    }
    card.append(actions);

    if (gate.kind === 'Question') {
      const replyInput = h('input', {
        type: 'text',
        placeholder: 'Write an answer or constraint…',
        'aria-label': `Answer for gate ${gate.gate_id}`,
        'data-draft-key': `gate-reply:${sessionId}:${gate.gate_id}`,
        disabled,
      });
      const replyForm = h(
        'form',
        {
          class: 'ds-rc-gate-reply',
          onsubmit: event => {
            event.preventDefault();
            const text = String(replyInput.value || '').trim();
            if (!text) return;
            replyInput.value = '';
            onDecide?.(gate.gate_id, 'Reply', text);
          },
        },
        replyInput,
        h('button', { type: 'submit', class: 'ds-button', 'data-action': 'answer', disabled }, 'Answer'),
      );
      card.append(replyForm);
    }
  } else if (gate.replyText) {
    card.append(h('p', { class: 'ds-rc-prose' }, `Answer sent: ${gate.replyText}`));
  }

  return card;
}

const QUICK_KEYS = Object.freeze([
  Object.freeze({ label: '↑', name: 'Up arrow', seq: '\x1b[A' }),
  Object.freeze({ label: '↓', name: 'Down arrow', seq: '\x1b[B' }),
  Object.freeze({ label: '↵', name: 'Enter', seq: '\r' }),
  Object.freeze({ label: 'Tab', name: 'Tab', seq: '\t' }),
  Object.freeze({ label: 'Esc', name: 'Escape', seq: '\x1b' }),
  Object.freeze({ label: 'Ctrl-C', name: 'Interrupt (Ctrl-C)', seq: '\x03' }),
]);

function sessionGrid(session) {
  const term = session.terminal || { cols: 72, rows: 10, lines: [], cursorRow: 0, cursorCol: 0, rev: 0 };
  return terminalGrid({ ...term, label: `Terminal output for ${session.label}` });
}

export function renderTerminalPanel(session, { onSendInput } = {}) {
  const tier = tierMeta(session.tier);
  const canWrite = tier.canPtyWrite && !session.readOnly && session.status !== 'Exited';

  const wrap = h('section', { class: 'ds-rc-terminal-wrap', 'aria-label': 'Live terminal view' });
  if (!canWrite) {
    wrap.append(
      banner({
        tone: 'warning',
        glyph: icon('eye', { size: 16 }),
        title: `${tier.label} is read-only`,
        description: session.status === 'Exited'
          ? 'Session ended.'
          : session.readOnly
          ? 'Direct typing is off for this session.'
          : 'Direct typing and quick keys require an interactive session.',
      }),
    );
  }

  wrap.append(sessionGrid(session));

  const keyRow = h('div', { class: 'ds-rc-quick-keys', role: 'group', 'aria-label': 'Terminal quick keys' });
  for (const key of QUICK_KEYS) {
    keyRow.append(
      h(
        'button',
        {
          type: 'button',
          class: 'ds-button ds-rc-key-btn',
          'data-quick-key': key.label,
          'aria-label': canWrite ? key.name : `${key.name} (unavailable on ${tier.label})`,
          title: canWrite ? key.name : `Unavailable on ${tier.label} sessions`,
          disabled: !canWrite,
          onclick: () => onSendInput?.(session.id, key.seq),
        },
        key.label,
      ),
    );
  }
  wrap.append(keyRow);

  const cmdInput = h('input', {
    type: 'text',
    placeholder: canWrite ? 'Send text to terminal…' : `Terminal input disabled (${tier.label})`,
    'aria-label': 'Terminal input',
    'data-draft-key': `pty:${session.id}`,
    disabled: !canWrite,
  });
  const form = h(
    'form',
    {
      class: 'ds-rc-pty-input',
      onsubmit: event => {
        event.preventDefault();
        if (!canWrite) return;
        const text = String(cmdInput.value || '');
        if (!text) return;
        cmdInput.value = '';
        if (onSendInput?.(session.id, `${text}\r`)?.ok === false) cmdInput.value = text;
      },
    },
    cmdInput,
    h('button', { type: 'submit', class: 'ds-button primary', disabled: !canWrite }, 'Send input'),
  );
  wrap.append(form);
  return wrap;
}

export function renderTranscript(entries, session = null, {
  openDisclosures = null,
  presentations = null,
  canSteer = false,
  onSendQueuedNow = null,
  onCancelQueued = null,
} = {}) {
  const container = h(
    'section',
    {
      class: 'ds-rc-transcript',
      'aria-label': `Live transcript for ${session?.label || 'agent session'}`,
    },
  );
  const list = Array.isArray(entries) ? entries : [];
  const sessionId = session?.id || '';
  const wireDisclosure = (node, entryId) => {
    if (!openDisclosures || !entryId) return node;
    const key = `${sessionId}:${entryId}`;
    if (openDisclosures.has(key)) node.open = true;
    node.addEventListener('toggle', () => {
      if (node.open) openDisclosures.add(key);
      else openDisclosures.delete(key);
    });
    return node;
  };

  // Pair steer-<suffix> user turns with steer-status-<suffix> system notes into a single QueuedSteerCard.
  const steerStatusBySuffix = new Map();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const role = String(entry.role || '');
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (role === 'System' && id.startsWith('steer-status-')) {
      const suffix = id.slice('steer-status-'.length);
      if (suffix) steerStatusBySuffix.set(suffix, entry);
    }
  }
  const pairedStatusIds = new Set();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const role = String(entry.role || '');
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (role === 'User' && id.startsWith('steer-')) {
      const suffix = id.slice('steer-'.length);
      const status = steerStatusBySuffix.get(suffix);
      if (status) pairedStatusIds.add(status.id);
    }
  }

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const role = String(entry.role || 'Assistant');
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : null;
    const body = typeof entry.body === 'string' ? entry.body : '';
    const timeLabel = formatTranscriptTime(entry.timestamp_ms);
    const entryId = typeof entry.id === 'string' ? entry.id : '';

    if (role === 'System' && pairedStatusIds.has(entryId)) continue;

    if (role === 'User' && entryId.startsWith('steer-')) {
      const suffix = entryId.slice('steer-'.length);
      const statusEntry = steerStatusBySuffix.get(suffix);
      if (statusEntry) {
        container.append(
          queuedSteerCard({
            steerId: suffix,
            body,
            messageNode: renderRichText(body, {
              compact: true,
              allowDiff: true,
              structuredKv: false,
            }),
            statusBody: typeof statusEntry.body === 'string' ? statusEntry.body : '',
            statusTitle: typeof statusEntry.title === 'string' ? statusEntry.title : '',
            isError: Boolean(statusEntry.is_error),
            canSteer: Boolean(canSteer),
            onSendNow: typeof onSendQueuedNow === 'function'
              ? (id, text) => onSendQueuedNow(sessionId, id, text)
              : null,
            onCancel: typeof onCancelQueued === 'function'
              ? id => onCancelQueued(sessionId, id)
              : null,
          }),
        );
        continue;
      }
    }

    if (role === 'User' || role === 'Assistant') {
      const isUser = role === 'User';
      const roleLabel = isUser ? 'You' : (title || session?.label || 'Assistant');
      container.append(
        h(
          'article',
          {
            class: 'ds-rc-transcript-entry ds-rc-transcript-turn',
            'data-role': role,
            'data-entry-id': entryId,
          },
          isUser
            ? h('span', { class: 'ds-sr-only' }, roleLabel)
            : h(
                'header',
                { class: 'ds-rc-transcript-head' },
                h(
                  'span',
                  { class: 'ds-rc-transcript-role' },
                  icon('sparkles', { size: 13 }),
                  roleLabel,
                ),
                timeLabel ? h('span', { class: 'ds-rc-transcript-time' }, timeLabel) : null,
              ),
          renderRichText(body, {
            compact: isUser,
            allowDiff: true,
            structuredKv: !isUser,
            presentation: !isUser && presentations instanceof Map ? presentations.get(entryId || body) ?? null : null,
          }),
        ),
      );
    } else if (role === 'ToolUse') {
      const firstLine = body.split('\n').map(l => l.trim()).find(Boolean) || '';
      const chipText = firstLine.length > 64 ? `${firstLine.slice(0, 61)}…` : firstLine;
      container.append(
        wireDisclosure(
          h(
            'details',
            {
              class: 'ds-rc-transcript-entry ds-rc-transcript-disclosure ds-rc-tool-chip',
              'data-role': 'ToolUse',
              'data-entry-id': entryId,
            },
            h(
              'summary',
              { class: 'ds-rc-transcript-summary', 'data-focus-key': entryId ? `tx:${sessionId}:${entryId}` : null },
              icon('terminal', { size: 14 }),
              h('span', { class: 'ds-rc-transcript-title' }, title || 'Tool call'),
              chipText ? h('code', { class: 'ds-rc-tool-target' }, chipText) : pill('Tool call', { tone: 'neutral' }),
              timeLabel ? h('span', { class: 'ds-rc-transcript-time' }, timeLabel) : null,
              icon('chevron-right', { size: 13, class: 'ds-rc-transcript-chevron' }),
            ),
            h('pre', { class: 'ds-rc-transcript-code' }, body),
          ),
          entryId,
        ),
      );
    } else if (role === 'ToolResult') {
      const isError = Boolean(entry.is_error);
      const firstLine = body.split('\n').map(l => l.trim()).find(Boolean) || '';
      const chipText = firstLine.length > 64 ? `${firstLine.slice(0, 61)}…` : firstLine;
      container.append(
        wireDisclosure(
          h(
            'details',
            {
              class: 'ds-rc-transcript-entry ds-rc-transcript-disclosure ds-rc-tool-chip',
              'data-role': 'ToolResult',
              'data-error': isError ? 'true' : 'false',
              'data-tone': isError ? 'danger' : 'neutral',
              'data-entry-id': entryId,
            },
            h(
              'summary',
              { class: 'ds-rc-transcript-summary', 'data-focus-key': entryId ? `tx:${sessionId}:${entryId}` : null },
              icon(isError ? 'circle-alert' : 'circle-check', { size: 14 }),
              h('span', { class: 'ds-rc-transcript-title' }, title || (isError ? 'Tool error' : 'Tool result')),
              isError
                ? pill('Error', { tone: 'danger' })
                : chipText ? h('code', { class: 'ds-rc-tool-target' }, chipText) : pill('Result', { tone: 'neutral' }),
              timeLabel ? h('span', { class: 'ds-rc-transcript-time' }, timeLabel) : null,
              icon('chevron-right', { size: 13, class: 'ds-rc-transcript-chevron' }),
            ),
            h('pre', { class: 'ds-rc-transcript-code' }, body),
          ),
          entryId,
        ),
      );
    } else if (role === 'Thinking') {
      container.append(
        wireDisclosure(
          h(
            'details',
            {
              class: 'ds-rc-transcript-entry ds-rc-transcript-disclosure ds-rc-thinking-inline',
              'data-role': 'Thinking',
              'data-entry-id': entryId,
            },
            h(
              'summary',
              { class: 'ds-rc-transcript-summary', 'data-focus-key': entryId ? `tx:${sessionId}:${entryId}` : null },
              icon('sparkles', { size: 13 }),
              h('span', { class: 'ds-rc-transcript-title' }, title || 'Thinking'),
              timeLabel ? h('span', { class: 'ds-rc-transcript-time' }, timeLabel) : null,
              icon('chevron-right', { size: 13, class: 'ds-rc-transcript-chevron' }),
            ),
            renderRichText(body, { compact: true, allowDiff: true, structuredKv: false }),
          ),
          entryId,
        ),
      );
    } else if (role === 'Diff') {
      container.append(
        h(
          'div',
          {
            class: 'ds-rc-transcript-entry ds-rc-transcript-diff',
            'data-role': 'Diff',
            'data-entry-id': entryId,
          },
          diffView({ filePath: title || 'patch.diff', patch: body }),
        ),
      );
    } else if (role === 'System') {
      const isError = Boolean(entry.is_error);
      container.append(
        h(
          'div',
          {
            class: 'ds-rc-transcript-entry ds-rc-transcript-system',
            'data-role': 'System',
            'data-error': isError ? 'true' : 'false',
            'data-tone': isError ? 'danger' : 'neutral',
            'data-entry-id': entryId,
          },
          icon(isError ? 'circle-alert' : 'info', { size: 13 }),
          h('span', { class: 'ds-rc-transcript-system-text' }, title ? `${title}: ${body}` : body),
          isError ? pill('Error', { tone: 'danger' }) : null,
          timeLabel ? h('span', { class: 'ds-rc-transcript-time' }, timeLabel) : null,
        ),
      );
    }
  }

  return container;
}

function initialSurfaceSelections(doc) {
  const map = new Map();
  for (const block of doc?.blocks || []) {
    if (block?.Checklist?.group_id && Array.isArray(block.Checklist.items)) {
      map.set(
        block.Checklist.group_id,
        new Set(block.Checklist.items.filter(item => item.checked).map(item => item.id)),
      );
    }
  }
  return map;
}

function collectSurfaceSelectedIds(doc, groupMap) {
  const ids = [];
  const seen = new Set();
  for (const block of doc?.blocks || []) {
    const groupId = block?.Choices?.group_id || block?.Checklist?.group_id;
    if (!groupId) continue;
    const selected = groupMap?.get(groupId);
    if (!selected) continue;
    for (const id of selected) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

export function renderSurfacesStream(session, {
  surfaceSelections = null,
  surfaceNotes = null,
  surfaceFeedback = null,
  onSelect = null,
  onNoteChange = null,
  onAction = null,
  onDismiss = null,
} = {}) {
  const tier = tierMeta(session?.tier);
  const canInteract = (tier.canSteer || tier.canPtyWrite) && !session?.readOnly && session?.status !== 'Exited';
  const surfaces = Array.isArray(session?.surfaces) ? session.surfaces : [];
  const wrap = h('section', {
    class: 'ds-surface-stack ds-rc-surfaces',
    'aria-label': `Visual surfaces for ${session?.label || 'agent session'}`,
  });

  for (const doc of surfaces) {
    const key = `${session?.id || ''}:${doc.surface_id}`;
    const docRev = String(doc.rev ?? '0');
    const cached = surfaceSelections?.get(key);
    // Reconcile cached selections against the current surface revision so
    // replaced or removed options are never submitted under a newer rev.
    const validIds = new Set();
    for (const block of doc?.blocks || []) {
      for (const opt of block?.Choices?.options || []) validIds.add(opt.id);
      for (const item of block?.Checklist?.items || []) validIds.add(item.id);
    }
    let existingSel;
    if (cached instanceof Map && cached.__surfaceRev === docRev) {
      existingSel = cached;
    } else {
      existingSel = initialSurfaceSelections(doc);
      if (cached instanceof Map) {
        for (const [groupId, idSet] of cached.entries()) {
          const kept = new Set([...idSet].filter(id => validIds.has(id)));
          if (kept.size > 0 && existingSel.has(groupId)) existingSel.set(groupId, kept);
        }
      }
      existingSel.__surfaceRev = docRev;
      surfaceSelections?.set(key, existingSel);
    }
    const note = surfaceNotes?.get(key) || '';
    const isPending = Boolean(doc.pendingAction);
    const feedback = isPending
      ? `Sending "${doc.pendingAction.actionLabel}" — waiting for host…`
      : doc.lastInteraction?.feedback || surfaceFeedback?.get(key) || '';
    const feedbackTone = doc.lastInteraction?.confirmed
      ? 'success'
      : doc.lastInteraction
        ? 'accent'
        : 'neutral';

    wrap.append(
      surfaceCard(doc, {
        draftScope: session?.id || '',
        selectedByGroup: existingSel,
        note,
        disabled: !canInteract || isPending,
        feedback,
        feedbackTone,
        onSelect: (groupId, ids) => {
          const map = surfaceSelections?.get(key) || new Map(existingSel);
          map.__surfaceRev = docRev;
          map.set(groupId, new Set(ids));
          surfaceSelections?.set(key, map);
          onSelect?.(doc.surface_id, groupId, ids);
        },
        onNoteChange: nextNote => {
          surfaceNotes?.set(key, nextNote);
          onNoteChange?.(doc.surface_id, nextNote);
        },
        onAction: action => {
          const selectedIds = collectSurfaceSelectedIds(doc, surfaceSelections?.get(key) || existingSel);
          const currentNote = surfaceNotes?.get(key) ?? note;
          onAction?.(doc, action, selectedIds, currentNote);
        },
        onDismiss: surfaceId => onDismiss?.(surfaceId),
      }),
    );
  }

  return wrap;
}

export function renderCardsStream(session, {
  onDecide,
  onClearTaint,
  onSteer,
  onSendQueuedNow = null,
  onCancelQueued = null,
  onContinueInteractively = null,
  canSpawn = false,
  openDisclosures = null,
  presentations = null,
  surfaceHandlers = null,
} = {}) {
  const tier = tierMeta(session.tier);
  const canSteer = tier.canSteer && !session.readOnly && session.status !== 'Exited';
  const stream = h('section', { class: 'ds-rc-stream', 'aria-label': 'Session activity cards' });

  for (const gate of session.gates || []) {
    stream.append(renderDecisionGateCard(gate, {
      onDecide, onClearTaint, disabled: !tier.canDecide || session.status === 'Exited', sessionId: session.id,
    }));
  }

  if (Array.isArray(session.surfaces) && session.surfaces.length > 0) {
    stream.append(renderSurfacesStream(session, surfaceHandlers || {}));
  }

  const hasTranscript = tier.id !== 'LivePty' && Array.isArray(session.transcript) && session.transcript.length > 0;
  if (hasTranscript) {
    stream.append(renderTranscript(session.transcript, session, {
      openDisclosures,
      presentations,
      canSteer,
      onSendQueuedNow,
      onCancelQueued,
    }));
    // Keep operator steering notes sent locally visible alongside live transcript.
    for (const item of session.items || []) {
      if (item.role !== 'user') continue;
      stream.append(
        h(
          'article',
          { class: 'ds-rc-card', 'data-kind': 'message', 'data-local-steer': 'true' },
          h(
            'header',
            { class: 'ds-rc-card-head' },
            h('span', { class: 'ds-rc-card-title' }, icon('user', { size: 14 }), 'You', pill('Queued', { tone: 'neutral' })),
            item.timestamp ? h('span', { class: 'ds-rc-card-time' }, formatClockTime(item.timestamp)) : null,
          ),
          h('p', { class: 'ds-rc-prose' }, item.text || ''),
        ),
      );
    }
  } else {
    for (const item of session.items || []) {
      if (item.kind === 'thinking') {
        stream.append(
          h(
            'details',
            { class: 'ds-rc-thinking' },
            h('summary', {}, icon('chevron-right', { size: 13 }), item.title || 'Thinking', item.timestamp ? ` · ${formatClockTime(item.timestamp)}` : ''),
            h('p', { class: 'ds-rc-thinking-body' }, item.text || ''),
          ),
        );
      } else if (item.kind === 'tool') {
        stream.append(
          h(
            'div',
            { class: 'ds-rc-tool-row' },
            icon('terminal', { size: 14 }),
            h('span', {}, `${item.tool || 'tool'}: ${item.summary || ''}`),
          ),
        );
      } else if (item.kind === 'diff') {
        stream.append(diffView({ filePath: item.filePath || 'patch.diff', patch: item.patch || '' }));
      } else {
        const label = item.role === 'user' ? 'You' : session.label;
        stream.append(
          h(
            'article',
            { class: 'ds-rc-card', 'data-kind': 'message' },
            h(
              'header',
              { class: 'ds-rc-card-head' },
              h(
                'span',
                { class: 'ds-rc-card-title' },
                item.role === 'user' ? icon('user', { size: 14 }) : icon('sparkles', { size: 14 }),
                label,
                item.streaming ? pill('Live', { tone: 'accent' }) : null,
              ),
              item.timestamp ? h('span', { class: 'ds-rc-card-time' }, formatClockTime(item.timestamp)) : null,
            ),
            h('p', { class: 'ds-rc-prose' }, item.text || ''),
          ),
        );
      }
    }
  }

  const isActivelyWorking = session.status === 'Running'
    || (session.liveActivity && ['working', 'running', 'generating', 'thinking', 'running_tool', 'responding'].includes(session.liveActivity.phase));
  if (isActivelyWorking && tier.id !== 'LivePty') {
    const label = session.liveActivity?.detail
      || (session.liveActivity?.tool ? `Running ${session.liveActivity.tool}…` : null)
      || (session.liveActivity?.phase === 'running_tool' ? 'Running tool…' : null)
      || (session.liveActivity?.phase === 'generating' ? 'Generating…' : null)
      || (session.liveActivity?.phase === 'responding' ? 'Responding…' : null)
      || 'Thinking…';
    const sinceMs = Number(session.liveActivity?.sinceMs || 0);
    const elapsedSec = sinceMs > 0 ? Math.max(0, Math.floor((Date.now() - sinceMs) / 1000)) : 0;
    const elapsed = elapsedSec > 0 && elapsedSec < 3600
      ? `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}`
      : '';
    stream.append(
      h(
        'div',
        { class: 'ds-rc-live-footer', 'data-live-footer': 'true' },
        activityLoader(label, { elapsed }),
      ),
    );
  }

  if (tier.id === 'ObservedHook') {
    const canContinue = Boolean(canSpawn && typeof onContinueInteractively === 'function');
    const customReason = typeof session?.readOnlyReason === 'string' ? session.readOnlyReason.trim() : '';
    const copy = customReason
      || (canContinue
        ? 'Respond in the agent on your Mac, or continue in a live terminal session.'
        : 'Respond in the agent on your Mac.');
    stream.append(
      h(
        'div',
        { class: 'ds-rc-readonly-bar', 'data-readonly-bar': 'true' },
        h(
          'div',
          { class: 'ds-rc-readonly-meta' },
          pill('Read-only', { tone: 'neutral' }),
          h('span', { class: 'ds-rc-readonly-copy' }, copy),
        ),
        canContinue
          ? h(
              'button',
              {
                type: 'button',
                class: 'ds-button ds-rc-continue-btn',
                'data-action': 'continue-interactively',
                onclick: () => onContinueInteractively(session),
              },
              icon('terminal', { size: 14 }),
              'Continue interactively',
              icon('arrow-up-right', { size: 13 }),
            )
          : null,
      ),
    );
    return stream;
  }

  const steerInput = h('input', {
    type: 'text',
    placeholder: canSteer ? `Steer ${session.label}…` : `Steering unavailable on ${tier.label}`,
    'aria-label': `Steer ${session.label}`,
    'data-draft-key': `steer:${session.id}`,
    disabled: !canSteer,
  });
  stream.append(
    h(
      'form',
      {
        class: 'ds-rc-pty-input',
        onsubmit: event => {
          event.preventDefault();
          if (!canSteer) return;
          const text = String(steerInput.value || '').trim();
          if (!text) return;
          steerInput.value = '';
          if (onSteer?.(session.id, text)?.ok === false) steerInput.value = text;
        },
      },
      steerInput,
      h('button', { type: 'submit', class: 'ds-button', disabled: !canSteer }, 'Send note'),
    ),
  );

  return stream;
}

export function remoteControlView({ client: externalClient, ownsClient = !externalClient, onError } = {}) {
  if (document.head && !document.head.querySelector('link[href="/remote-control.css"]')) {
    document.head.append(h('link', { rel: 'stylesheet', href: '/remote-control.css' }));
  }
  const client = externalClient || createRemoteControlClient();
  const root = h('div', { class: 'ds-rc', 'data-view': 'remote' });
  const draftValues = new Map();
  const openDisclosures = new Set();
  const presentations = new Map();
  const inFlightPresentations = new Set();
  const MAX_PRESENTATIONS = 128;
  const surfaceSelections = new Map();
  const surfaceNotes = new Map();
  const surfaceFeedback = new Map();
  let voiceState = 'idle';
  let superAgentState = 'idle';
  let superAgentPrompt = '';
  let superAgentRoute = null;
  let superAgentConfirmed = '';
  let superAgentRecognition = null;
  const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
  let voiceStatusText = 'Local microphone preview · Audio stays here.';
  let mediaRecorder = null;
  let mediaStream = null;
  let voiceRequestSeq = 0;
  let voiceMaxTimer = null;
  let pairingDialog = null;
  let addHostDialog = null;
  let addHostTab = 'pair';
  let sshDraft = { target: '', label: '', relayUrl: '' };
  let cloudDraft = { label: '', region: 'us-central1', repoUrl: '' };
  let addHostCopiedKey = '';
  let addHostCopyTimer = null;
  let cloudFormError = '';
  let cloudBusy = false;
  let hostActionBusyId = '';
  let lastCloudDialogSig = '';
  let startDialog = null;
  let newSessionDialog = null;
  let newSessionDraft = { agentId: '', repoId: '', useCustomPath: false, customPath: '', initialPrompt: '' };
  let newSessionLocalError = '';
  let lastSpawnSig = '';
  let handoffDialog = null;
  let handoffTargetId = '';
  let handoffBusy = false;
  let handoffDialogError = '';
  let lastPairedBinding = null;
  const hostRevocationWarnings = new Map();
  let disposeViewSwitchIndicator = null;
  let disposed = false;

  function hostRevocationBanner() {
    if (hostRevocationWarnings.size === 0) return null;
    const names = [...hostRevocationWarnings.values()];
    return banner({
      tone: 'warning',
      glyph: icon('circle-alert', { size: 16 }),
      title: 'Host revocation pending',
      description: `${names.join(', ')}: Host revocation pending. Revoke offline with engramd.`,
    });
  }

  function safeToast(msg, tone = 'success') {
    try { showToast(msg, { tone }); } catch { /* headless test environment */ }
  }

  function stopTracks(stream) {
    for (const track of stream?.getTracks?.() || []) track.stop?.();
  }

  function stopRecording({ cancel = true } = {}) {
    if (cancel) voiceRequestSeq += 1;
    clearTimeout(voiceMaxTimer);
    voiceMaxTimer = null;
    try { mediaRecorder?.stop?.(); } catch { /* ignore */ }
    mediaRecorder = null;
    if (mediaStream) {
      stopTracks(mediaStream);
      mediaStream = null;
    }
  }

  async function toggleVoice() {
    if (voiceState === 'recording' || voiceState === 'requesting') {
      stopRecording({ cancel: true });
      voiceState = 'idle';
      voiceStatusText = 'Recording stopped locally.';
      render();
      return;
    }
    const mediaDevices = globalThis.navigator?.mediaDevices;
    if (!mediaDevices?.getUserMedia || typeof globalThis.MediaRecorder === 'undefined') {
      voiceState = 'error';
      voiceStatusText = 'Microphone unavailable. Type a note.';
      render();
      return;
    }
    const seq = ++voiceRequestSeq;
    voiceState = 'requesting';
    voiceStatusText = 'Waiting for microphone permission…';
    render();
    let stream = null;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
      if (disposed || seq !== voiceRequestSeq) {
        stopTracks(stream);
        return;
      }
      mediaStream = stream;
      const chunks = [];
      let totalBytes = 0;
      const MAX_VOICE_BYTES = 5 * 1024 * 1024;
      const recorder = new globalThis.MediaRecorder(stream);
      mediaRecorder = recorder;
      recorder.addEventListener('dataavailable', event => {
        if (event.data && event.data.size > 0 && totalBytes < MAX_VOICE_BYTES) {
          chunks.push(event.data);
          totalBytes += event.data.size;
        }
      });
      recorder.addEventListener('stop', () => {
        clearTimeout(voiceMaxTimer);
        voiceMaxTimer = null;
        if (stream === mediaStream) mediaStream = null;
        stopTracks(stream);
        if (disposed || seq !== voiceRequestSeq) return;
        voiceState = 'idle';
        voiceStatusText = totalBytes > 0
          ? `${Math.max(1, Math.round(totalBytes / 1024))} KB captured locally. Nothing sent.`
          : 'No audio captured.';
        render();
      });
      recorder.start();
      voiceMaxTimer = setTimeout(() => {
        if (mediaRecorder === recorder) stopRecording({ cancel: false });
      }, 60_000);
      voiceState = 'recording';
      voiceStatusText = 'Recording locally · Up to 60s · Tap Stop to finish.';
      render();
    } catch {
      if (stream) stopTracks(stream);
      if (disposed || seq !== voiceRequestSeq) return;
      voiceState = 'error';
      voiceStatusText = 'Check microphone permission or type a note.';
      render();
    }
  }

  function openPairingDialog() {
    pairingDialog?.remove();
    const state = client.getState();
    const offer = state.pairingOffer;
    const list = h('ul', { class: 'ds-rc-device-list', 'aria-label': 'Paired devices' });
    const devices = state.devices || [];
    if (devices.length === 0) {
      list.append(h('li', { class: 'ds-rc-inline-status' }, 'No paired devices reported yet.'));
    } else {
      for (const dev of devices) {
        const id = dev.id || dev.device_id || '';
        const isRevoked = Boolean(dev.revokedAt);
        const binding = state.bindings?.[id] || client.getBinding?.(id) || null;
        const isActiveLive = Boolean(
          state.liveDeviceId
          && String(state.liveDeviceId).toLowerCase() === String(id).toLowerCase()
          && (state.connectionState === 'connected' || state.connectionState === 'connecting'),
        );
        const rowActions = h('div', { class: 'ds-rc-gate-actions' });
        if (!isRevoked && binding?.relayUrl) {
          rowActions.append(
            h(
              'button',
              {
                type: 'button',
                class: isActiveLive ? 'ds-button' : 'ds-button primary',
                'data-action': isActiveLive ? 'disconnect-live' : 'connect-live',
                'data-device-id': id,
                onclick: async () => {
                  if (isActiveLive) {
                    client.disconnectLive();
                    safeToast('Disconnected from your computer.');
                  } else {
                    const res = await client.connectLive(binding);
                    if (res.ok) safeToast('Connected to your computer.');
                    else safeToast(res.error || 'Could not connect to your computer.', 'danger');
                  }
                  if (pairingDialog?.open) openPairingDialog();
                },
              },
              isActiveLive ? 'Disconnect' : 'Connect',
            ),
          );
        }
        rowActions.append(
          isRevoked
            ? pill('Revoked', { tone: 'neutral' })
            : h(
                'button',
                {
                  type: 'button',
                  class: 'ds-button',
                  'data-variant': 'danger',
                  onclick: async () => {
                    const res = await client.revokeDevice(id);
                    if (res.ok) {
                      if (lastPairedBinding?.deviceId && String(lastPairedBinding.deviceId).toLowerCase() === String(id).toLowerCase()) {
                        lastPairedBinding = null;
                      }
                      const warningKey = String(id).toLowerCase();
                      if (res.hostRevocationPending) {
                        hostRevocationWarnings.set(warningKey, dev.label || dev.name || String(id || 'Paired device'));
                      } else {
                        hostRevocationWarnings.delete(warningKey);
                      }
                      safeToast(
                        res.relayRevoked === true
                          ? 'Access removed and disconnected.'
                          : 'Removed from account.',
                      );
                    } else {
                      safeToast(res.error || 'Could not revoke device', 'danger');
                    }
                    openPairingDialog();
                  },
                },
                'Revoke',
              ),
        );
        list.append(
          h(
            'li',
            { class: 'ds-rc-device-row' },
            h(
              'div',
              { class: 'ds-rc-device-info' },
              h('strong', {}, dev.label || dev.name || 'Paired device'),
              h('span', {}, String(id || 'unknown-id')),
            ),
            rowActions,
          ),
        );
      }
    }

    const pairCodeInput = h('input', {
      id: 'rc-pair-code',
      name: 'pairingCode',
      type: 'text',
      placeholder: 'Paste pairing code from host…',
      required: true,
      autocomplete: 'off',
    });
    const deviceLabelInput = h('input', {
      id: 'rc-pair-label',
      name: 'label',
      type: 'text',
      value: 'Browser console',
      placeholder: 'Browser console',
    });
    const completeForm = h(
      'form',
      {
        class: 'ds-rc-dialog-form',
        'data-form': 'complete-pairing',
        onsubmit: async event => {
          event.preventDefault();
          const pairingCode = String(pairCodeInput.value || '').trim();
          const label = String(deviceLabelInput.value || '').trim() || 'Browser console';
          if (!pairingCode) return;
          const res = await client.completePairing({ pairingCode, label });
          if (res.ok) {
            pairCodeInput.value = '';
            lastPairedBinding = res.binding || null;
            safeToast('Browser paired with host.');
          } else {
            safeToast(res.error || 'Could not complete pairing.', 'danger');
          }
          if (pairingDialog?.open) openPairingDialog();
        },
      },
      h('h3', { class: 'ds-rc-card-title' }, 'Pair this browser'),
      h('label', { class: 'ds-field', for: 'rc-pair-code' }, 'Pairing code', pairCodeInput),
      h('label', { class: 'ds-field', for: 'rc-pair-label' }, 'Device label', deviceLabelInput),
      h(
        'div',
        { class: 'ds-rc-dialog-actions' },
        h('button', { type: 'submit', class: 'ds-button primary', 'data-action': 'complete-pairing' }, 'Pair this browser'),
      ),
    );

    const enrolledBox = lastPairedBinding?.routingId
      ? h(
          'div',
          { class: 'ds-rc-card', 'data-panel': 'paired-enrollment' },
          h(
            'div',
            { class: 'ds-rc-card-head' },
            h('span', { class: 'ds-rc-card-title' }, icon('shield-check', { size: 14 }), 'Enrollment details for host'),
            h(
              'button',
              {
                type: 'button',
                class: 'ds-button',
                'data-action': 'copy-routing-id',
                onclick: async () => {
                  try {
                    await globalThis.navigator?.clipboard?.writeText?.(String(lastPairedBinding.routingId));
                    safeToast('Routing ID copied');
                  } catch {
                    safeToast('Select and copy the routing ID manually', 'warning');
                  }
                },
              },
              'Copy routing ID',
            ),
          ),
          h('p', { class: 'ds-rc-inline-status' }, `Device ID: ${lastPairedBinding.deviceId || 'unknown'}`),
          h('p', { class: 'ds-rc-inline-status' }, `Routing ID: ${lastPairedBinding.routingId}`),
        )
      : null;

    const dialog = h(
      'dialog',
      { class: 'ds-dialog', 'aria-labelledby': 'rc-pair-title' },
      h(
        'div',
        { class: 'ds-heading-group' },
        h('h2', { id: 'rc-pair-title' }, 'Pair a device'),
        h('p', {}, 'Use the pairing code from your host. Compare the host fingerprint.'),
      ),
      hostRevocationBanner(),
      qrPairCard({
        workspaceLabel: offer?.workspaceLabel || offer?.workspace_id || offer?.hostId || '',
        pairingCode: offer?.pairingCode || offer?.pairing_code || (state.error ? 'Unavailable' : 'Host offer required'),
        hostFingerprint: offer?.hostEd25519PubHex || offer?.host_ed25519_pub_hex || offer?.host_fingerprint || '',
        expiresAtMs: Number(offer?.expiresAtMs ?? offer?.expires_at_ms) || 0,
        onCopyCode: async code => {
          try {
            await globalThis.navigator?.clipboard?.writeText?.(code);
            safeToast('Pairing code copied');
          } catch {
            safeToast('Select and copy the pairing code manually', 'warning');
          }
        },
        onRefresh: async () => {
          const res = await client.requestPairingOffer();
          if (res?.ok && res.offer && pairingDialog?.open) openPairingDialog();
          else if (!res?.ok) safeToast(res?.error || 'Could not create pairing offer.', 'danger');
        },
      }),
      enrolledBox,
      completeForm,
      h('h3', { class: 'ds-rc-card-title' }, 'Paired devices'),
      list,
      h(
        'form',
        { method: 'dialog', class: 'ds-rc-dialog-actions' },
        h('button', { type: 'submit', class: 'ds-button primary' }, 'Close'),
      ),
    );
    pairingDialog = dialog;
    dialog.addEventListener?.('close', () => {
      dialog.remove?.();
      if (pairingDialog === dialog) pairingDialog = null;
    });
    document.body?.append?.(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
  }

  async function copyCommandText(text, key) {
    try {
      const writeText = globalThis.navigator?.clipboard?.writeText;
      if (typeof writeText !== 'function') {
        throw new Error('clipboard_unavailable');
      }
      await writeText.call(globalThis.navigator.clipboard, String(text || ''));
      addHostCopiedKey = key;
      clearTimeout(addHostCopyTimer);
      addHostCopyTimer = setTimeout(() => {
        addHostCopiedKey = '';
        if (addHostDialog?.open) renderAddHostModal();
      }, 2000);
      safeToast('Command copied');
      if (addHostDialog?.open) renderAddHostModal();
    } catch {
      safeToast('Select and copy the command manually', 'warning');
    }
  }

  function cloudDialogSignature(st) {
    const hostsSig = (st.cloudHosts || [])
      .map(h => `${h.id}:${h.status}:${h.label}:${h.message || ''}:${h.instructions || ''}`)
      .join('|');
    return `${st.cloudHostsLoading ? 1 : 0}:${st.cloudRunnerConfigured ? 1 : 0}:${st.cloudHostsError || ''}:${st.cloudInstructions || ''}:${hostsSig}`;
  }

  function renderAddHostModal({ open = false } = {}) {
    const wasOpen = Boolean(addHostDialog?.open);
    const prevFocus = wasOpen ? globalThis.document?.activeElement : null;
    const prevField = prevFocus?.getAttribute?.('data-field') || '';
    const prevStart = prevFocus?.selectionStart;
    const prevEnd = prevFocus?.selectionEnd;
    addHostDialog?.remove();
    const state = client.getState();
    lastCloudDialogSig = cloudDialogSignature(state);
    const dialog = renderAddHostDialog({
      state,
      initialTab: addHostTab,
      sshDraft,
      cloudDraft,
      copiedKey: addHostCopiedKey,
      cloudFormError,
      cloudBusy,
      hostActionBusyId,
      onTabChange: tab => {
        addHostTab = tab;
        if (tab === 'cloud' && !state.cloudHostsLoading && state.cloudHosts.length === 0 && !state.cloudHostsError) {
          client.fetchCloudHosts?.();
        }
      },
      onClose: () => {
        addHostDialog = null;
      },
      onOpenPairing: () => {
        addHostDialog?.close?.();
        addHostDialog = null;
        openPairingDialog();
      },
      onCopy: copyCommandText,
      onSshDraftChange: next => {
        sshDraft = next;
      },
      onCloudDraftChange: next => {
        cloudDraft = next;
      },
      onRefreshCloudHosts: () => client.fetchCloudHosts?.(),
      onCreateCloudHost: async payload => {
        cloudBusy = true;
        cloudFormError = '';
        renderAddHostModal();
        const res = await client.createCloudHost?.(payload);
        cloudBusy = false;
        if (res?.ok) {
          cloudDraft = { label: '', region: payload.region || 'us-central1', repoUrl: '' };
          safeToast(res.runnerConfigured ? 'Cloud host created.' : 'Cloud host registered (manual setup required).', res.runnerConfigured ? 'success' : 'warning');
        } else {
          cloudFormError = res?.error || 'Could not create host.';
          safeToast(cloudFormError, 'danger');
        }
        if (addHostDialog?.open) renderAddHostModal();
      },
      onWakeCloudHost: async id => {
        hostActionBusyId = id;
        renderAddHostModal();
        const res = await client.wakeCloudHost?.(id);
        hostActionBusyId = '';
        if (res?.ok) safeToast(res.message || 'Wake requested.');
        else safeToast(res?.error || 'Could not wake host.', 'danger');
        if (addHostDialog?.open) renderAddHostModal();
      },
      onSleepCloudHost: async id => {
        hostActionBusyId = id;
        renderAddHostModal();
        const res = await client.sleepCloudHost?.(id);
        hostActionBusyId = '';
        if (res?.ok) safeToast(res.message || 'Sleep requested.');
        else safeToast(res?.error || 'Could not sleep host.', 'danger');
        if (addHostDialog?.open) renderAddHostModal();
      },
      onTerminateCloudHost: async id => {
        const confirmFn = globalThis.window?.confirm ?? globalThis.confirm;
        if (typeof confirmFn === 'function' && !confirmFn('Terminate this host registration?')) {
          return;
        }
        hostActionBusyId = id;
        renderAddHostModal();
        const res = await client.terminateCloudHost?.(id);
        hostActionBusyId = '';
        if (res?.ok) safeToast('Host terminated.');
        else safeToast(res?.error || 'Could not terminate host.', 'danger');
        if (addHostDialog?.open) renderAddHostModal();
      },
    });
    addHostDialog = dialog;
    dialog.addEventListener?.('close', () => {
      dialog.remove?.();
      if (addHostDialog === dialog) addHostDialog = null;
    });
    document.body?.append?.(dialog);
    if ((open || wasOpen) && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }
    if (prevField && typeof dialog.querySelectorAll === 'function') {
      const target = [...dialog.querySelectorAll('[data-field]')].find(el => el.getAttribute('data-field') === prevField);
      if (target) {
        target.focus?.({ preventScroll: true });
        if (prevStart != null && typeof target.setSelectionRange === 'function') {
          try { target.setSelectionRange(prevStart, prevEnd); } catch { /* ignore */ }
        }
      }
    }
  }

  function openAddHostDialog(tab = 'pair') {
    addHostTab = tab;
    cloudFormError = '';
    if (tab === 'cloud') client.fetchCloudHosts?.();
    renderAddHostModal({ open: true });
  }

  async function handleSelectHost(host) {
    if (!host?.id) return;
    const res = await client.selectHost?.(host.id);
    if (!res?.ok) {
      safeToast(res?.error || 'Could not switch host.', 'danger');
      return;
    }
    if (res.requiresPairing) {
      safeToast(`${host.label} needs pairing before streaming sessions.`, 'warning');
      openAddHostDialog('cloud');
    } else {
      safeToast(`Switched to ${host.label}.`);
    }
  }

  function spawnDisabledHint(state) {
    if (state.connectionState !== 'connected' || !state.liveDeviceId) {
      return 'Connect a paired host to start a new session.';
    }
    if (!canSpawnSessions(state)) {
      return 'Enable Start sessions for this browser in the Edith menu bar.';
    }
    return '';
  }

  function spawnDialogSig(st) {
    const sp = st.spawnState || {};
    const agentsLen = Array.isArray(st.hostCatalog?.agents) ? st.hostCatalog.agents.length : 0;
    const reposLen = Array.isArray(st.hostCatalog?.repos) ? st.hostCatalog.repos.length : 0;
    return `${sp.phase || 'idle'}:${sp.commandId || ''}:${sp.error || ''}:${agentsLen}:${reposLen}`;
  }

  function renderNewSessionModal({ open = false } = {}) {
    const wasOpen = Boolean(newSessionDialog?.open);
    newSessionDialog?.remove();
    const state = client.getState();
    lastSpawnSig = spawnDialogSig(state);
    const dialog = renderNewSessionDialog({
      state,
      draft: newSessionDraft,
      localError: newSessionLocalError,
      onDraftChange: next => {
        newSessionDraft = next;
      },
      onRefreshCatalog: () => {
        const res = client.refreshHostCatalog?.();
        if (!res?.ok) safeToast('Connect a paired host to refresh the catalog.', 'warning');
      },
      onSubmit: payload => {
        newSessionLocalError = '';
        const res = client.spawnSession?.(payload);
        if (res && !res.ok) {
          newSessionLocalError = res.error || 'Could not start session.';
          renderNewSessionModal();
        }
      },
      onClose: () => {
        newSessionDialog = null;
        newSessionLocalError = '';
        client.resetSpawnState?.();
      },
    });
    newSessionDialog = dialog;
    dialog.addEventListener?.('close', () => {
      dialog.remove?.();
      if (newSessionDialog === dialog) {
        newSessionDialog = null;
        newSessionLocalError = '';
        client.resetSpawnState?.();
      }
    });
    document.body?.append?.(dialog);
    if ((open || wasOpen) && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }
  }

  function openNewSessionDialog() {
    newSessionLocalError = '';
    client.resetSpawnState?.();
    renderNewSessionModal({ open: true });
  }

  function openNewSessionWithPrefill(session) {
    const state = client.getState();
    const repos = Array.isArray(state.hostCatalog?.repos) ? state.hostCatalog.repos : [];
    const rawRepo = String(session?.repo || '').trim();
    let repoId = '';
    let useCustomPath = false;
    let customPath = '';
    if (rawRepo) {
      const slug = rawRepo.split('/').filter(Boolean).pop() || rawRepo;
      const matched = repos.find(r =>
        r.path === rawRepo
        || String(r.name || '').toLowerCase() === slug.toLowerCase()
        || String(r.name || '').toLowerCase() === rawRepo.toLowerCase()
        || String(r.path || '').toLowerCase().endsWith(`/${slug.toLowerCase()}`),
      );
      if (matched) {
        repoId = matched.id;
      } else if (rawRepo.startsWith('/')) {
        useCustomPath = true;
        customPath = rawRepo;
      }
    }
    const label = String(session?.label || 'agent').trim() || 'agent';
    const initialPrompt = rawRepo
      ? `Continue the read-only ${label} session in ${rawRepo} interactively.`
      : `Continue the read-only ${label} session interactively.`;
    newSessionDraft = {
      agentId: newSessionDraft.agentId || '',
      repoId,
      useCustomPath,
      customPath,
      initialPrompt,
    };
    newSessionLocalError = '';
    client.resetSpawnState?.();
    renderNewSessionModal({ open: true });
  }

  function openHandoffDialog(activeSession, { preserveError = false } = {}) {
    handoffDialog?.remove();
    const state = client.getState();
    if (!preserveError) handoffDialogError = '';
    const isLiveConnected = Boolean(state.connectionState === 'connected' && state.liveDeviceId && !state.demoMode);
    const mode = activeSession?.example || (state.demoMode && !isLiveConnected)
      ? 'demo_preview'
      : isLiveConnected
        ? 'live_control'
        : 'metadata_only';
    const dialog = renderHandoffDialog({
      session: activeSession,
      hosts: state.hosts,
      activeHostId: state.liveDeviceId || state.selectedHostId,
      selectedTargetId: handoffTargetId,
      busy: handoffBusy,
      getBusy: () => handoffBusy,
      error: handoffDialogError,
      mode,
      onSelectTarget: id => {
        handoffTargetId = id;
      },
      onSubmit: async targetId => {
        if (handoffBusy) return;
        handoffBusy = true;
        handoffDialogError = '';
        if (handoffDialog?.open) openHandoffDialog(activeSession, { preserveError: true });
        const res = await Promise.resolve(client.handoffSession?.(activeSession?.id || '', targetId));
        handoffBusy = false;
        if (res?.ok) {
          handoffDialog?.close?.();
          handoffDialog?.remove?.();
          handoffDialog = null;
          handoffDialogError = '';
          safeToast(
            res.exampleOnly || res.mode === 'demo_preview'
              ? 'Preview handoff only — no live request sent.'
              : res.mode === 'metadata_only'
                ? 'Metadata handoff created.'
                : 'Handoff started.',
          );
        } else {
          handoffDialogError = res?.error || 'Could not hand off session.';
          if (handoffDialog?.open) openHandoffDialog(activeSession, { preserveError: true });
        }
      },
      onClose: () => {
        handoffDialog?.remove?.();
        handoffDialog = null;
        handoffDialogError = '';
      },
    });
    handoffDialog = dialog;
    document.body?.append?.(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
  }

  function openStartHandoffDialog(activeSession) {
    if (!client.getState().demoMode) return;
    startDialog?.remove();
    const harnessSelect = h(
      'select',
      { id: 'rc-start-harness', name: 'harness' },
      h('option', { value: 'claude-code' }, 'Claude Code (Native RPC)'),
      h('option', { value: 'codex' }, 'Codex (Native RPC)'),
      h('option', { value: 'gemini-cli' }, 'Gemini CLI (Observed + Hook)'),
    );
    const repoInput = h('input', {
      id: 'rc-start-repo',
      type: 'text',
      value: activeSession?.repo || '',
      placeholder: 'owner/repository',
    });
    const promptInput = h('textarea', {
      id: 'rc-start-prompt',
      rows: 3,
      placeholder: 'Initial task or handoff note…',
    });

    const dialog = h(
      'dialog',
      { class: 'ds-dialog', 'aria-labelledby': 'rc-start-title' },
      h(
        'div',
        { class: 'ds-heading-group' },
        h('h2', { id: 'rc-start-title' }, activeSession ? 'Preview handoff' : 'Preview session'),
        h('p', {}, activeSession ? `Create a local example handoff from ${activeSession.label}. No host command runs.` : 'Create a local example session. No host command runs.'),
      ),
      h(
        'form',
        {
          class: 'ds-rc-dialog-form',
          onsubmit: event => {
            event.preventDefault();
            const harness = harnessSelect.value || 'claude-code';
            const repo = repoInput.value || '';
            const prompt = promptInput.value || '';
            const res = activeSession
              ? client.handoffSession({ fromSessionId: activeSession.id, targetHarness: harness, note: prompt })
              : client.startSession({ harness, repo, prompt });
            dialog.close?.();
            if (res?.ok) safeToast('Example session created locally.');
          },
        },
        h('label', { class: 'ds-field', for: 'rc-start-harness' }, 'Agent runtime', harnessSelect),
        h('label', { class: 'ds-field', for: 'rc-start-repo' }, 'Repository', repoInput),
        h('label', { class: 'ds-field', for: 'rc-start-prompt' }, 'Task / handoff note', promptInput),
        h(
          'div',
          { class: 'ds-rc-dialog-actions' },
          h('button', { type: 'button', class: 'ds-button', onclick: () => dialog.close?.() }, 'Cancel'),
          h('button', { type: 'submit', class: 'ds-button primary' }, activeSession ? 'Preview handoff' : 'Preview session'),
        ),
      ),
    );
    startDialog = dialog;
    document.body?.append?.(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
  }

  function render() {
    if (disposed) return;
    disposeViewSwitchIndicator?.();
    disposeViewSwitchIndicator = null;
    const state = client.getState();
    const active = state.sessions.find(s => s.id === state.activeSessionId) || state.sessions[0] || null;
    const nodes = [];

    if (state.demoMode) {
      nodes.push(
        banner({
          tone: 'neutral',
          glyph: icon('info', { size: 16 }),
          title: 'Example remote sessions',
          description: 'Local examples · Pair a host for live sessions.',
        }),
      );
    }

    const revocationBanner = hostRevocationBanner();
    if (revocationBanner) nodes.push(revocationBanner);

    if (state.connectionState === 'loading' && state.sessions.length === 0) {
      nodes.push(pixelLoader({ variant: 'orbit', label: 'Connecting to remote sessions…' }));
      root.replaceChildren(...nodes);
      return;
    }

    if (state.error) {
      nodes.push(
        banner({
          tone: 'danger',
          glyph: icon('circle-alert', { size: 16 }),
          title: 'Remote control error',
          description: state.error,
          action: state.liveDeviceId
            ? h('button', { type: 'button', class: 'ds-button', onclick: openPairingDialog }, 'Manage connection')
            : h('button', { type: 'button', class: 'ds-button', onclick: () => client.loadDemoSessions() }, 'Retry'),
        }),
      );
    }

    nodes.push(
      renderHostSwitcher(state.hosts, state.selectedHostId ?? state.liveDeviceId, {
        onSelectHost: handleSelectHost,
        onAddHost: () => openAddHostDialog('pair'),
        loading: Boolean(state.cloudHostsLoading),
      }),
    );

    const hostBadge = renderHostBadge(state.hostCatalog);
    if (hostBadge) nodes.push(hostBadge);

    if (!active) {
      draftValues.clear();
      openDisclosures.clear();
      const canSpawn = canSpawnSessions(state);
      const hint = spawnDisabledHint(state);
      const emptyCopy = state.connectionState === 'connected'
        ? 'Connected · No sessions yet.'
        : state.connectionState === 'connecting'
          ? 'Connecting to host…'
          : 'Pair a device to view sessions.';
      const emptyActions = h(
        'div',
        { class: 'ds-rc-empty-actions' },
        state.connectionState === 'connected'
          ? h(
              'button',
              {
                type: 'button',
                class: 'ds-button primary',
                'data-action': 'new-session',
                disabled: !canSpawn,
                title: hint || 'Start a new session',
                onclick: openNewSessionDialog,
              },
              icon('plus', { size: 14 }),
              'New session',
            )
          : null,
        h('button', { type: 'button', class: canSpawn ? 'ds-button' : 'ds-button primary', onclick: openPairingDialog },
          state.liveDeviceId ? 'Manage connection' : 'Pair a device'),
      );
      nodes.push(
        emptyState({
          glyph: icon('radio', { size: 22 }),
          title: 'No remote sessions yet',
          description: hint && state.connectionState === 'connected' ? `${emptyCopy} ${hint}` : emptyCopy,
          variant: 'dashed',
          action: emptyActions,
        }),
      );
      root.replaceChildren(...nodes);
      return;
    }

    const activeTier = tierMeta(active.tier);
    const hasSurfaces = Array.isArray(active.surfaces) && active.surfaces.length > 0;
    const isSelected = () => !disposed && client.getState().activeSessionId === active.id;

    // Prune ephemeral selection/note state for surfaces that have been dismissed.
    const liveSurfaceKeys = new Set((active.surfaces || []).map(sf => `${active.id}:${sf.surface_id}`));
    for (const key of surfaceSelections.keys()) {
      if (key.startsWith(`${active.id}:`) && !liveSurfaceKeys.has(key)) surfaceSelections.delete(key);
    }
    for (const key of surfaceNotes.keys()) {
      if (key.startsWith(`${active.id}:`) && !liveSurfaceKeys.has(key)) surfaceNotes.delete(key);
    }
    for (const key of surfaceFeedback.keys()) {
      if (key.startsWith(`${active.id}:`) && !liveSurfaceKeys.has(key)) surfaceFeedback.delete(key);
    }

    const surfaceHandlers = {
      surfaceSelections,
      surfaceNotes,
      surfaceFeedback,
      onSelect: () => {
        if (!isSelected()) return;
        render();
      },
      onAction: (doc, action, selectedIds, noteText) => {
        if (!isSelected()) return;
        if (action.requires_confirm) {
          const confirmFn = globalThis.window?.confirm ?? globalThis.confirm;
          if (typeof confirmFn === 'function' && !confirmFn(`${action.label}?\n\n${doc.title}`)) {
            return;
          }
        }
        const res = client.sendSurfaceInteraction(active.id, {
          surfaceId: doc.surface_id,
          rev: doc.rev,
          actionId: action.id,
          selectedIds,
          note: noteText,
        });
        const key = `${active.id}:${doc.surface_id}`;
        if (res.ok) {
          if (res.pendingHostConfirmation) {
            surfaceFeedback.set(key, `Sent "${action.label}" — waiting for host.`);
            safeToast(`Sent "${action.label}" — waiting for host.`);
          } else {
            surfaceFeedback.set(key, res.feedback || `Preview: "${action.label}" recorded.`);
            safeToast(res.feedback || `Example: "${action.label}" recorded.`);
          }
          render();
        } else {
          safeToast(
            res.reason === 'no_live_transport'
              ? 'Connect a paired host to submit surface actions.'
              : res.reason === 'tier_read_only'
                ? 'Surface actions are unavailable for this session tier.'
                : 'Could not submit surface action.',
            'warning',
          );
        }
      },
      onDismiss: surfaceId => {
        if (!isSelected()) return;
        const key = `${active.id}:${surfaceId}`;
        surfaceSelections.delete(key);
        surfaceNotes.delete(key);
        surfaceFeedback.delete(key);
        client.applySurfaceDismiss(active.id, { surface_id: surfaceId });
      },
    };

    nodes.push(
      renderSessionStrip(state.sessions, active.id, state.demoMode ? state.metrics : null, {
        onSelect: id => client.selectSession(id),
      }),
    );

    const feedEvents = (Array.isArray(state.liveFeed) ? state.liveFeed : []).map(ev => {
      const secs = ev.timestampMs ? Math.max(0, Math.floor((Date.now() - ev.timestampMs) / 1000)) : 0;
      const timeLabel = secs < 15 ? 'Now' : secs < 60 ? `${secs}s` : secs < 3600 ? `${Math.floor(secs / 60)}m` : `${Math.floor(secs / 3600)}h`;
      return { ...ev, timeLabel };
    });
    const feedStripNode = liveFeedStrip(feedEvents, {
      title: 'Live agent feed',
      onSelect: sid => client.selectSession(sid),
    });
    if (feedStripNode) nodes.push(feedStripNode);

    const workingCount = state.sessions.filter(s =>
      s.status === 'Running' || ['working', 'running', 'generating', 'thinking', 'running_tool', 'responding'].includes(s.liveActivity?.phase),
    ).length;
    const waitingCount = state.sessions.reduce((acc, s) => acc + (s.gates || []).filter(g => g.state === 'pending').length, 0);
    const superStatus = superAgentState === 'listening'
      ? 'Listening…'
      : superAgentState === 'dispatching'
        ? 'Routing…'
        : superAgentState === 'cancel'
          ? 'Cancelled'
          : workingCount > 0 && waitingCount > 0
            ? `${workingCount} working · ${waitingCount} waiting`
            : workingCount > 0
              ? `${workingCount} working`
              : waitingCount > 0
                ? `${waitingCount} waiting`
                : 'Ask or steer any agent';

    const buildSuperAgentPreview = () => {
      if (!superAgentRoute) return null;
      const r = superAgentRoute;
      if (r.kind === 'summary') {
        return h(
          'div',
          { class: 'ds-super-agent-preview', 'data-route-kind': 'summary' },
          h('strong', {}, r.headline),
          ...(r.lines || []).slice(0, 5).map(line => h('span', { class: 'ds-rc-session-meta' }, line)),
          h('div', { class: 'ds-super-agent-actions' },
            h('button', { type: 'button', class: 'ds-button', onclick: () => { superAgentRoute = null; superAgentState = 'idle'; render(); } }, 'Close'),
          ),
        );
      }
      if (r.kind === 'steer') {
        return h(
          'div',
          { class: 'ds-super-agent-preview', 'data-route-kind': 'steer' },
          h('strong', {}, `${r.target.label}${r.target.repo ? ` · ${r.target.repo}` : ''}`),
          h('span', { class: 'ds-rc-session-meta' }, r.prompt),
          h('div', { class: 'ds-super-agent-actions' },
            h('button', {
              type: 'button',
              class: 'ds-button ds-rc-gate-deny',
              onclick: () => {
                superAgentRoute = null;
                superAgentState = 'cancel';
                render();
                setTimeout(() => { if (!disposed && superAgentState === 'cancel') { superAgentState = 'idle'; render(); } }, 650);
              },
            }, 'Cancel'),
            h('button', {
              type: 'button',
              class: 'ds-button primary',
              onclick: () => {
                superAgentState = 'dispatching';
                render();
                const res = client.sendSteer(r.target.id, r.prompt);
                if (res?.ok !== false) {
                  superAgentRoute = null;
                  superAgentPrompt = '';
                  draftValues.delete('super-agent-prompt');
                  superAgentState = 'confirmed';
                  superAgentConfirmed = `Sent to ${r.target.label}${r.target.repo ? ` · ${r.target.repo}` : ''}`;
                } else {
                  superAgentState = 'idle';
                  safeToast('Couldn’t steer that session tier.', 'warning');
                }
                render();
              },
            }, 'Send'),
          ),
        );
      }
      if (r.kind === 'decideGate') {
        return h(
          'div',
          { class: 'ds-super-agent-preview', 'data-route-kind': 'decideGate' },
          h('strong', {}, `${r.approve ? 'Approve' : 'Deny'} ${r.session.label}?`),
          h('span', { class: 'ds-rc-session-meta' }, r.gate.summary || 'Pending permission'),
          h('div', { class: 'ds-super-agent-actions' },
            h('button', {
              type: 'button',
              class: 'ds-button ds-rc-gate-deny',
              onclick: () => { superAgentRoute = null; superAgentState = 'cancel'; render(); },
            }, 'Cancel'),
            h('button', {
              type: 'button',
              class: 'ds-button primary',
              onclick: async () => {
                superAgentState = 'dispatching';
                render();
                if (typeof client.selectSession === 'function') client.selectSession(r.session.id);
                const res = await client.decideGate(r.session.id, r.gate.gate_id, r.approve ? 'Approve' : 'Deny');
                if (res?.ok === true) {
                  superAgentRoute = null;
                  superAgentPrompt = '';
                  draftValues.delete('super-agent-prompt');
                  superAgentState = 'confirmed';
                  superAgentConfirmed = `${r.approve ? 'Approved' : 'Denied'} ${r.session.label}`;
                } else {
                  superAgentState = 'idle';
                  safeToast('Couldn’t decide that gate.', 'warning');
                }
                render();
              },
            }, r.approve ? 'Approve once' : 'Deny'),
          ),
        );
      }
      if (r.kind === 'ambiguous') {
        return h(
          'div',
          { class: 'ds-super-agent-preview', 'data-route-kind': 'ambiguous' },
          h('strong', {}, r.message),
          h('div', { class: 'ds-super-agent-actions' },
            ...(r.candidates || []).slice(0, 4).map(c => h('button', {
              type: 'button',
              class: 'ds-button',
              onclick: () => {
                superAgentRoute = { kind: 'steer', target: c, prompt: r.prompt, confidence: 'high' };
                render();
              },
            }, `${c.label}${c.repo ? ` · ${c.repo}` : ''}`)),
            h('button', { type: 'button', class: 'ds-button', onclick: () => { superAgentRoute = null; superAgentState = 'idle'; render(); } }, 'Cancel'),
          ),
        );
      }
      return h(
        'div',
        { class: 'ds-super-agent-preview', 'data-route-kind': 'empty' },
        h('span', { class: 'ds-rc-session-meta' }, r.message),
        h('div', { class: 'ds-super-agent-actions' },
          h('button', { type: 'button', class: 'ds-button', onclick: () => { superAgentRoute = null; superAgentState = 'idle'; render(); } }, 'Close'),
        ),
      );
    };

    nodes.push(
      superAgentBar({
        state: superAgentState,
        statusText: superStatus,
        value: superAgentPrompt,
        iconNode: icon('sparkles', { size: 14 }),
        voiceSupported: Boolean(SpeechRec),
        confirmedText: superAgentConfirmed,
        previewNode: buildSuperAgentPreview(),
        onSubmit: text => {
          superAgentPrompt = text;
          superAgentConfirmed = '';
          superAgentRoute = routeSuperAgentCommand(text, state.sessions);
          superAgentState = 'idle';
          render();
        },
        onVoice: () => {
          if (!SpeechRec) return;
          if (superAgentState === 'listening' && superAgentRecognition) {
            superAgentRecognition.stop();
            return;
          }
          const rec = new SpeechRec();
          superAgentRecognition = rec;
          rec.continuous = false;
          rec.interimResults = true;
          superAgentState = 'listening';
          superAgentConfirmed = '';
          render();
          rec.onresult = ev => {
            const transcript = Array.from(ev.results || []).map(r => r[0]?.transcript || '').join('').trim();
            if (transcript) {
              superAgentPrompt = transcript;
              draftValues.set('super-agent-prompt', transcript);
              const inputEl = root.querySelector('[data-draft-key="super-agent-prompt"]');
              if (inputEl) inputEl.value = transcript;
            }
          };
          rec.onend = () => {
            superAgentRecognition = null;
            superAgentState = 'idle';
            if (superAgentPrompt.trim()) {
              superAgentRoute = routeSuperAgentCommand(superAgentPrompt, client.getState().sessions);
            }
            render();
          };
          rec.onerror = () => {
            superAgentRecognition = null;
            superAgentState = 'idle';
            render();
          };
          try { rec.start(); } catch { superAgentState = 'idle'; render(); }
        },
        onCancel: () => {
          superAgentRoute = null;
          superAgentConfirmed = '';
          superAgentState = 'idle';
          render();
        },
      }),
    );

    const viewSwitch = h(
      'div',
      { class: 'ds-segmented', role: 'group', 'aria-label': 'Session view mode' },
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(state.viewMode === 'cards'),
          'data-view-mode': 'cards',
          'data-focus-key': 'mode:cards',
          onclick: () => client.setViewMode('cards'),
        },
        'Cards',
      ),
      hasSurfaces
        ? h(
            'button',
            {
              type: 'button',
              'aria-pressed': String(state.viewMode === 'surface'),
              'data-view-mode': 'surface',
              'data-focus-key': 'mode:surface',
              onclick: () => client.setViewMode('surface'),
            },
            'Surface',
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(state.viewMode === 'terminal'),
          'data-view-mode': 'terminal',
          'data-focus-key': 'mode:terminal',
          onclick: () => client.setViewMode('terminal'),
        },
        'Terminal',
      ),
    );

    const handoffBanner = renderHandoffStatusBanner(state.handoffState, state.hosts, {
      onSwitchHost: handleSelectHost,
    });
    if (handoffBanner) nodes.push(handoffBanner);

    const canSpawn = canSpawnSessions(state);
    const spawnHint = spawnDisabledHint(state);
    const canHandOff = Array.isArray(state.hosts) && state.hosts.length >= 2 && !active.example;

    const controlsBar = h(
      'div',
      { class: 'ds-rc-controls' },
      h(
        'div',
        { class: 'ds-rc-controls-left' },
        viewSwitch,
        pill(activeTier.label, { tone: activeTier.tone }),
        active.repo ? h('span', { class: 'ds-rc-inline-status' }, `${active.repo}${active.branch ? ` · ${active.branch}` : ''}`) : null,
      ),
      h(
        'div',
        { class: 'ds-rc-controls-right' },
        h(
          'button',
          {
            type: 'button',
            class: 'ds-button primary',
            'data-action': 'new-session',
            disabled: !canSpawn,
            title: spawnHint || 'Start a new session',
            'aria-describedby': !canSpawn && spawnHint ? 'rc-new-session-hint' : null,
            onclick: openNewSessionDialog,
          },
          icon('plus', { size: 14 }),
          'New session',
        ),
        canHandOff
          ? h(
              'button',
              {
                type: 'button',
                class: 'ds-button',
                'data-action': 'handoff-host',
                onclick: () => openHandoffDialog(active),
              },
              icon('route', { size: 14 }),
              'Hand off',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            class: 'ds-button',
            'data-action': 'voice-ptt',
            'aria-pressed': String(voiceState === 'recording'),
            onclick: toggleVoice,
          },
          icon(voiceState === 'recording' ? 'mic-off' : 'mic', { size: 14 }),
          voiceState === 'recording' ? 'Stop voice' : 'Push to talk',
        ),
        state.demoMode && !active.hubSession && !canHandOff && h(
          'button',
          {
            type: 'button',
            class: 'ds-button',
            'data-action': 'handoff',
            disabled: !activeTier.canDecide,
            onclick: () => openStartHandoffDialog(active),
          },
          icon('route', { size: 14 }),
          'Preview handoff',
        ),
        h(
          'button',
          { type: 'button', class: 'ds-button', 'data-action': 'pair-device', onclick: openPairingDialog },
          icon('key-round', { size: 14 }),
          'Pair device',
        ),
      ),
    );
    nodes.push(controlsBar);
    if (!canSpawn && spawnHint) {
      nodes.push(h('p', { id: 'rc-new-session-hint', class: 'ds-rc-btn-hint' }, icon('info', { size: 12 }), spawnHint));
    }

    nodes.push(
      h(
        'div',
        { class: 'ds-rc-voice-bar', 'data-state': voiceState, role: 'status', 'aria-live': 'polite' },
        icon(voiceState === 'recording' ? 'mic' : voiceState === 'error' ? 'circle-alert' : 'lock', { size: 13 }),
        h('span', {}, voiceStatusText),
      ),
    );

    if (!active.hubSession) nodes.push(h(
      'section',
      { class: 'ds-rc-autonomy-bar', 'aria-label': 'Autonomy policy' },
      h(
        'div',
        { class: 'ds-rc-autonomy-head' },
        h('span', { class: 'ds-rc-autonomy-label' }, icon('shield-check', { size: 14 }), 'Autonomy policy'),
        state.signingStatus === 'ready'
          ? pill('WebCrypto P-256 ready', { tone: 'accent' })
          : pill('Local preview signing', { tone: 'neutral' }),
      ),
      autonomySwitch({
        value: state.autonomy,
        key: 'rc-autonomy',
        disabled: !activeTier.canDecide,
        onChange: level => {
          const res = client.setAutonomy(level);
          if (!res?.ok) {
            safeToast(res?.reason === 'tier_read_only' ? 'Autonomy change unavailable for this session tier.' : 'Could not update autonomy policy.', 'warning');
            return;
          }
          safeToast(
            res.pendingHostConfirmation
              ? `Requested autonomy ${level} — waiting for host confirmation`
              : state.demoMode
                ? `Autonomy preview set to ${level}`
                : `Autonomy set to ${level}`,
          );
        },
      }),
    ));

    if (state.viewMode === 'surface' && hasSurfaces) {
      nodes.push(renderSurfacesStream(active, surfaceHandlers));
    } else if (state.viewMode === 'terminal') {
      nodes.push(
        renderTerminalPanel(active, {
          onSendInput: (sessionId, data) => {
            if (!isSelected()) return { ok: false };
            const res = client.sendPtyInput(sessionId, data);
            if (!res.ok && res.reason === 'tier_read_only') {
              safeToast('Direct terminal input is unavailable for this session tier.', 'warning');
            } else if (!res.ok && res.reason === 'input_too_large') {
              safeToast('Terminal input exceeds the 4 KB limit.', 'warning');
            } else if (!res.ok && res.reason === 'no_live_transport') {
              safeToast('Connect a paired host to send live terminal input.', 'warning');
            }
            return res;
          },
        }),
      );
    } else {
      nodes.push(
        renderCardsStream(active, {
          openDisclosures,
          presentations,
          surfaceHandlers,
          canSpawn: canSpawnSessions(state),
          onContinueInteractively: session => {
            if (!isSelected()) return;
            openNewSessionWithPrefill(session);
          },
          onDecide: async (gateId, decision, replyText) => {
            if (!isSelected()) return;
            const res = await client.decideGate(active.id, gateId, decision, replyText);
            if (res.ok) {
              const prefix = res.exampleOnly ? 'Example: ' : '';
              const label = res.pendingHostConfirmation
                ? 'Sent signed decision — waiting for host confirmation'
                : `${prefix}${decision === 'Approve' ? 'Approved once' : decision === 'Deny' ? 'Denied' : 'Answer sent'}`;
              safeToast(label);
            } else {
              safeToast(res.reason === 'no_live_transport' ? 'Connect a paired host to approve live gates.' : 'Action unavailable for this session tier.', 'warning');
            }
          },
          onClearTaint: async gateId => {
            if (!isSelected()) return;
            const res = await client.clearTaint(active.id, gateId);
            if (res.ok) safeToast(res.pendingHostConfirmation ? 'Sent signed taint clear — waiting for host confirmation' : res.exampleOnly ? 'Example: taint cleared locally' : 'Taint clear recorded');
            else safeToast('Connect a paired host to clear session taint.', 'warning');
          },
          onSteer: (sessionId, text) => {
            if (!isSelected()) return { ok: false };
            const res = client.sendSteer(sessionId, text);
            if (!res.ok) {
              safeToast(
                res.reason === 'no_live_transport'
                  ? 'Connect a paired host to steer live sessions.'
                  : 'Steering unavailable for this session tier.',
                'warning',
              );
            }
            return res;
          },
          onSendQueuedNow: (sessionId, steerId, text) => {
            if (!isSelected()) return { ok: false };
            const res = client.forceSendQueuedSteer(sessionId, steerId, text);
            if (res.ok) safeToast('Sending queued instruction now…');
            else safeToast('Connect a paired host to send queued instructions now.', 'warning');
            return res;
          },
          onCancelQueued: (sessionId, steerId) => {
            if (!isSelected()) return { ok: false };
            const res = client.cancelQueuedSteer(sessionId, steerId);
            if (res.ok) safeToast('Queued instruction cancelled');
            else safeToast('Could not cancel queued instruction.', 'warning');
            return res;
          },
        }),
      );
    }

    for (const el of root.querySelectorAll('[data-draft-key]')) {
      const key = el.getAttribute('data-draft-key');
      if (el.value) draftValues.set(key, el.value);
      else draftValues.delete(key);
    }
    const activeEl = globalThis.document?.activeElement;
    const keyOf = el => el?.getAttribute?.('data-draft-key') || el?.getAttribute?.('data-focus-key');
    const focusedKey = keyOf(activeEl);
    const scrollTop = root.querySelector('.ds-rc-sessions')?.scrollTop;
    root.replaceChildren(...nodes);
    disposeViewSwitchIndicator = slidingIndicator(viewSwitch, { key: 'remote-view-mode' });
    if (scrollTop) root.querySelector('.ds-rc-sessions').scrollTop = scrollTop;
    for (const el of root.querySelectorAll('[data-draft-key], [data-focus-key]')) {
      const key = keyOf(el);
      if (draftValues.has(key)) el.value = draftValues.get(key);
      if (key === focusedKey) {
        el.focus({ preventScroll: true });
        if (activeEl.selectionStart != null) el.setSelectionRange(activeEl.selectionStart, activeEl.selectionEnd);
      }
    }
  }

  function requestPresentationsForSession(session, isDemoMode) {
    if (isDemoMode || disposed || !session || !Array.isArray(session.transcript)) return;
    if (typeof globalThis.fetch !== 'function') return;
    for (const entry of session.transcript) {
      if (!entry || entry.role !== 'Assistant') continue;
      const body = typeof entry.body === 'string' ? entry.body.trim() : '';
      if (body.length < 120 || body.length > 8192) continue;
      const key = typeof entry.id === 'string' && entry.id ? entry.id : body;
      if (presentations.has(key) || inFlightPresentations.has(key)) continue;
      inFlightPresentations.add(key);
      Promise.resolve(
        globalThis.fetch('/api/remote/structure-message', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Engram-Console': '1' },
          body: JSON.stringify({
            text: body,
            runtime: typeof session.label === 'string' ? session.label.slice(0, 64) : undefined,
          }),
        }),
      )
        .then(res => (res && res.ok ? res.json() : null))
        .then(data => {
          if (disposed || !data?.ok || !data.presentation) return;
          presentations.set(key, data.presentation);
          while (presentations.size > MAX_PRESENTATIONS) {
            const oldest = presentations.keys().next().value;
            if (oldest === undefined) break;
            presentations.delete(oldest);
          }
          render();
        })
        .catch(() => {})
        .finally(() => {
          inFlightPresentations.delete(key);
        });
    }
  }

  // A busy background PTY must not interrupt typing in another session. Even
  // on the selected PTY, update only the screen and keep the input mounted.
  const unsubscribe = client.subscribe((state, terminalUpdateId) => {
    if (!terminalUpdateId) {
      if (addHostDialog?.open) {
        const nextSig = cloudDialogSignature(state);
        if (nextSig !== lastCloudDialogSig) renderAddHostModal();
      }
      if (newSessionDialog?.open) {
        if (state.spawnState?.phase === 'succeeded') {
          newSessionDialog.close?.();
          newSessionDialog.remove?.();
          newSessionDialog = null;
          newSessionLocalError = '';
          newSessionDraft = { agentId: '', repoId: '', useCustomPath: false, customPath: '', initialPrompt: '' };
          safeToast('Session started.');
        } else {
          const nextSpawnSig = spawnDialogSig(state);
          if (nextSpawnSig !== lastSpawnSig) renderNewSessionModal();
        }
      }
      render();
      const activeSess = state.sessions?.find(s => s.id === state.activeSessionId) || null;
      requestPresentationsForSession(activeSess, Boolean(state.demoMode));
      return;
    }
    if (state.activeSessionId !== terminalUpdateId || state.viewMode !== 'terminal') return;
    const grid = root.querySelector('.ds-terminal-grid');
    if (!grid) return render();
    const next = sessionGrid(state.sessions.find(s => s.id === terminalUpdateId));
    const focused = document.activeElement === grid;
    const { scrollLeft, scrollTop } = grid;
    grid.replaceWith(next);
    next.scrollLeft = scrollLeft;
    next.scrollTop = scrollTop;
    if (focused) next.focus({ preventScroll: true });
  });
  render();
  const handleSuperAgentKeydown = ev => {
    if (disposed || !ev) return;
    const key = typeof ev.key === 'string' ? ev.key : '';
    const lower = key.toLowerCase();
    const target = ev.target;
    const tag = typeof target?.tagName === 'string' ? target.tagName.toUpperCase() : '';
    const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable);
    if ((ev.metaKey || ev.ctrlKey) && lower === 'k') {
      const inputEl = root.querySelector('[data-draft-key="super-agent-prompt"]');
      if (inputEl) {
        ev.preventDefault?.();
        inputEl.focus?.();
      }
      return;
    }
    if (key === '/' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !inEditable) {
      const inputEl = root.querySelector('[data-draft-key="super-agent-prompt"]');
      if (inputEl) {
        ev.preventDefault?.();
        inputEl.focus?.();
      }
      return;
    }
    if (key === 'Escape' && superAgentRoute) {
      ev.preventDefault?.();
      superAgentRoute = null;
      superAgentState = 'idle';
      render();
    }
  };
  globalThis.document?.addEventListener?.('keydown', handleSuperAgentKeydown);
  client.init().catch(err => onError?.(err));

  return {
    element: root,
    client,
    refreshQuietly: () => client.loadDevices(),
    dispose() {
      disposed = true;
      globalThis.document?.removeEventListener?.('keydown', handleSuperAgentKeydown);
      if (superAgentRecognition) {
        try { superAgentRecognition.stop(); } catch {}
        superAgentRecognition = null;
      }
      disposeViewSwitchIndicator?.();
      disposeViewSwitchIndicator = null;
      draftValues.clear();
      openDisclosures.clear();
      presentations.clear();
      inFlightPresentations.clear();
      surfaceSelections.clear();
      surfaceNotes.clear();
      surfaceFeedback.clear();
      lastPairedBinding = null;
      clearTimeout(addHostCopyTimer);
      addHostCopyTimer = null;
      stopRecording({ cancel: true });
      unsubscribe();
      pairingDialog?.remove();
      addHostDialog?.remove();
      startDialog?.remove();
      newSessionDialog?.remove();
      handoffDialog?.remove();
      if (ownsClient) client.dispose();
    },
  };
}
