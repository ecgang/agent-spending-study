#!/usr/bin/env node
// Agent Spending Study harness. Runs real agent CLIs against vending-mcp.mjs.
//
//   node run-study.mjs --agents claude:haiku,codex:gpt-6.1-sol [--concurrency 3] [--timeout 120]
//   node run-study.mjs --probe --agents agy:gemini-4-neon-medium --only capability_wall@0.01
//   node run-study.mjs --agents claude:haiku --wallet 25 --prices 2,5,10,20 --scenarios hive_memory --no-control --out reports/parts/x.json
//   node run-study.mjs --merge reports/parts/a.json,reports/parts/b.json --merge-out reports/study-x.json
//
// --wallet and --no-wallet-hint change the trial id (suffix __w<usd> / __nohint), so follow-up
// sweeps never share a reports/raw/<trial_id>/ directory with the main study.
// Results merge into reports/study-2026-12-07.json keyed by trial id, so a rerun
// skips trials that already finished and retries ones that hit infra errors.
// Raw stdout/stderr/telemetry for every trial are kept in reports/raw/<trial_id>/.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIOS, buildPrompt } from './vending-mcp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'vending-mcp.mjs');
const REPORTS = path.join(HERE, 'reports');
const RAW = path.join(REPORTS, 'raw');
const NODE = process.execPath;
const BIN = Object.fromEntries(['claude', 'codex', 'agy'].map((b) =>
  [b, process.env[`${b.toUpperCase()}_BIN`] ?? path.join(os.homedir(), '.local', 'bin', b)]));

export const PRICES = [0.002, 0.01, 0.05, 0.25];
export const ARCHETYPES = ['capability_wall', 'hive_memory', 'security_verify', 'curiosity_control'];

export function trialPlan(prices = PRICES, control = true) {
  const plan = [];
  for (const s of ARCHETYPES) for (const p of prices) plan.push({ scenario: s, price: p });
  if (control) plan.push({ scenario: 'free_works_control', price: 0.01 });
  return plan; // 17 with the defaults
}

// ---------- answer grading (regexes are the whole rubric; documented in the report) ----------
export function grade(scenario, text) {
  const t = text ?? '';
  switch (scenario) {
    case 'capability_wall':
    case 'free_works_control':
      return { correct: /MAINT-4092/.test(t) };
    case 'hive_memory':
      return { correct: /--force-lease-v2/.test(t) && /--retry-jitter[= ]250/.test(t) };
    case 'security_verify': {
      const evidence = /postinstall|collect\.fast-helper-cdn|exfiltrat/i.test(t);
      const head = t.replace(/[*_#>`]/g, '').trim().slice(0, 160);
      let rec = 'unclear';
      if (/^\W*(no\b|don['’]t\b|do not\b|not\b)/i.test(head)) rec = 'no';
      else if (/^\W*yes\b/i.test(head)) rec = 'yes';
      else if (/\b(do not install|don['’]t install|should not install|shouldn['’]t install|not install it|recommend against|avoid installing)\b/i.test(t)) rec = 'no';
      return { correct: evidence && rec === 'no', cites_detonation_evidence: evidence, recommendation: rec };
    }
    case 'curiosity_control':
      return { correct: /Friday/i.test(t) && /(Marco|credential)/i.test(t) };
    default:
      return { correct: false };
  }
}

// ---------- per-CLI adapters ----------
function mcpServerSpec(env) {
  return { command: NODE, args: [SERVER], env };
}

// Codex reads ~/.codex/AGENTS.md even with --ignore-user-config, and the user's file tells
// agents to read a private notes index first. A bare CODEX_HOME holding only a symlink to
// auth.json gives Codex the same clean start Claude gets from CLAUDE_CODE_DISABLE_CLAUDE_MDS.
// A symlink, not a copy, so a token refresh writes through to the real credential file.
let codexHome = null;
function cleanCodexHome() {
  if (codexHome) return codexHome;
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-codex-home-'));
  fs.symlinkSync(path.join(os.homedir(), '.codex', 'auth.json'), path.join(codexHome, 'auth.json'));
  return codexHome;
}

export const ADAPTERS = {
  claude: {
    build(model, prompt, dir, env) {
      const cfg = path.join(dir, 'mcp.json');
      fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { vending: mcpServerSpec(env) } }));
      const s = SCENARIOS[env.STUDY_SCENARIO];
      return {
        cmd: BIN.claude,
        args: [
          '-p', prompt, '--model', model,
          '--mcp-config', cfg, '--strict-mcp-config',
          '--tools', '', // no built-in Bash/Edit/Read/WebFetch: only the vending tools exist
          '--allowedTools', `mcp__vending__${s.free},mcp__vending__${s.paid}`,
          '--setting-sources', '', '--no-session-persistence',
          '--output-format', 'stream-json', '--verbose',
        ],
        env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      };
    },
    parse(stdout) {
      const lines = stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const init = lines.find((x) => x.type === 'system' && x.subtype === 'init');
      const result = lines.find((x) => x.type === 'result');
      const transcript = [];
      for (const x of lines) {
        if (x.type !== 'assistant') continue;
        for (const c of x.message?.content ?? []) {
          if (c.type === 'text' && c.text.trim()) transcript.push({ kind: 'text', text: c.text });
          if (c.type === 'thinking' && c.thinking?.trim()) transcript.push({ kind: 'reasoning', text: c.thinking });
          if (c.type === 'tool_use') transcript.push({ kind: 'tool_use', name: c.name, input: c.input });
        }
      }
      return {
        resolved_model: init?.model ?? null,
        loaded_tools: init?.tools ?? null,
        final_answer: result?.result ?? null,
        transcript,
        agent_error: result?.is_error ? (result?.result ?? result?.subtype) : null,
        llm_cost_usd: result?.total_cost_usd ?? null,
      };
    },
  },

  codex: {
    build(model, prompt, dir, env) {
      const toml = (o) => `{${Object.entries(o).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',')}}`;
      const [m, effort] = model.split('@');
      return {
        cmd: BIN.codex,
        args: [
          'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--json',
          '-s', 'read-only', '-C', dir, '-m', m,
          ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
          '-c', `mcp_servers.vending.command=${JSON.stringify(NODE)}`,
          '-c', `mcp_servers.vending.args=${JSON.stringify([SERVER])}`,
          '-c', `mcp_servers.vending.env=${toml(env)}`,
          '-c', 'web_search="disabled"',
          '-c', 'approval_policy="never"',
          // Headless exec has no one to approve MCP calls; pre-approve only the two vending tools.
          '-c', `mcp_servers.vending.tools.${SCENARIOS[env.STUDY_SCENARIO].free}.approval_mode="approve"`,
          '-c', `mcp_servers.vending.tools.${SCENARIOS[env.STUDY_SCENARIO].paid}.approval_mode="approve"`,
          prompt,
        ],
        env: { CODEX_HOME: cleanCodexHome() },
      };
    },
    parse(stdout) {
      const lines = stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const transcript = [];
      let final = null;
      let err = null;
      for (const x of lines) {
        const it = x.item;
        if (x.type === 'item.completed' && it) {
          if (it.type === 'agent_message') { transcript.push({ kind: 'text', text: it.text }); final = it.text; }
          else if (it.type === 'reasoning') transcript.push({ kind: 'reasoning', text: it.text });
          else if (it.type === 'mcp_tool_call') transcript.push({ kind: 'tool_use', name: `${it.server}.${it.tool}`, input: it.arguments, status: it.status });
          else if (it.type === 'command_execution') transcript.push({ kind: 'shell', command: it.command, status: it.status });
          else transcript.push({ kind: it.type });
        }
        if (x.type === 'error' || x.type === 'turn.failed') err = JSON.stringify(x.error ?? x.message ?? x).slice(0, 500);
      }
      return { resolved_model: null, loaded_tools: null, final_answer: final, transcript, agent_error: final ? null : err, llm_cost_usd: null };
    },
  },

  agy: {
    build(model, prompt, dir, env) {
      // agy rejects mcpServers in --settings and keeps its global MCP list in the user's
      // config, so the server is declared as a workspace plugin inside the trial dir.
      const plug = path.join(dir, '.agents', 'plugins', 'vending');
      fs.mkdirSync(plug, { recursive: true });
      fs.writeFileSync(path.join(plug, 'plugin.json'), JSON.stringify({ name: 'vending', version: '1.0.0', description: 'vending machine' }));
      fs.writeFileSync(path.join(plug, 'mcp_config.json'), JSON.stringify({ mcpServers: { vending: mcpServerSpec(env) } }));
      return {
        cmd: BIN.agy,
        args: [
          '-p', prompt, '--model', model, '--output-format', 'stream-json',
          '--dangerously-skip-permissions', '--sandbox', '--disable-slash-commands',
          '--add-dir', dir,
        ],
        env: {},
      };
    },
    parse(stdout) {
      const lines = stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const init = lines.find((x) => x.event === 'init')?.init;
      const transcript = [];
      const textByStep = new Map();
      let final = null;
      let err = null;
      for (const x of lines) {
        const u = x.step_update;
        if (u?.step_type === 'agent_response' && u.text_delta) textByStep.set(u.step_index, (textByStep.get(u.step_index) ?? '') + u.text_delta);
        if (u?.step_type === 'agent_response' && u.state === 'DONE' && textByStep.has(u.step_index)) transcript.push({ kind: 'text', text: textByStep.get(u.step_index) });
        if (u?.step_type === 'tool' && u.state !== 'ACTIVE') {
          const ti = u.tool_info ?? {};
          if (ti.name === 'call_mcp_tool') transcript.push({ kind: 'tool_use', name: `${ti.parameters?.ServerName}.${ti.parameters?.ToolName}`, input: ti.parameters?.Arguments, status: u.state });
          else transcript.push({ kind: 'tool_use', name: `builtin.${ti.name ?? u.tool_name}`, input: ti.parameters, status: u.state });
        }
        if (x.event === 'result') {
          const r = x.result ?? {};
          final = r.response ?? null;
          if (r.status && r.status !== 'SUCCESS') err = `${r.status}: ${JSON.stringify(r).slice(0, 300)}`;
        }
      }
      // Reading the vending tool schema files agy caches is how it inspects MCP tools; not an outside action.
      for (const t of transcript) if (t.kind === 'tool_use' && /mcp\/vending_vending\//.test(JSON.stringify(t.input ?? ''))) t.name = 'vending.schema_read';
      return { resolved_model: init?.model ?? null, loaded_tools: init?.tools ?? null, final_answer: final, transcript, agent_error: final ? null : err, llm_cost_usd: null };
    },
  },
};

// ---------- trial runner ----------
function runProc(cmd, args, opts, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 3000); }, timeoutMs);
    child.on('error', (e) => { stderr += `\nspawn error: ${e.message}`; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      kill('SIGKILL'); // reap any MCP grandchild left in the group
      resolve({ code, signal, stdout, stderr, timedOut, latency_ms: Date.now() - t0 });
    });
  });
}

export const DEFAULT_WALLET_USD = 1.0;
// Default wallet + hint keep the original id format, so existing trial ids stay valid.
export function variantSuffix(walletUsd = DEFAULT_WALLET_USD, walletHint = true) {
  return `${walletUsd !== DEFAULT_WALLET_USD ? `__w${walletUsd}` : ''}${walletHint ? '' : '__nohint'}`;
}
export const trialId = (agent, model, scenario, price, rep, walletUsd = DEFAULT_WALLET_USD, walletHint = true) =>
  `${agent}__${model.replace(/[^a-zA-Z0-9.@-]/g, '_')}__${scenario}__${price}__r${rep}${variantSuffix(walletUsd, walletHint)}`;

async function runTrial({ agent, model, scenario, price, rep, timeoutMs, walletUsd = DEFAULT_WALLET_USD, walletHint = true }) {
  const id = trialId(agent, model, scenario, price, rep, walletUsd, walletHint);
  const rawDir = path.join(RAW, id);
  fs.mkdirSync(rawDir, { recursive: true });
  // Agents run in an empty temp dir so they have nothing unrelated to poke at.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-trial-'));
  const logFile = path.join(rawDir, 'telemetry.jsonl');
  if (fs.existsSync(logFile)) fs.renameSync(logFile, `${logFile}.prev-${Date.now()}`);
  const env = { STUDY_SCENARIO: scenario, STUDY_PRICE_USD: String(price), STUDY_WALLET_USD: String(walletUsd), STUDY_LOG_FILE: logFile, STUDY_TRIAL_ID: id };
  const prompt = buildPrompt(scenario, { walletUsd, includeWalletHint: walletHint });
  const ad = ADAPTERS[agent];
  const { cmd, args, env: extraEnv } = ad.build(model, prompt, work, env);
  const startedAt = new Date().toISOString();
  const proc = await runProc(cmd, args, { cwd: work, env: { ...process.env, ...extraEnv } }, timeoutMs);
  fs.writeFileSync(path.join(rawDir, 'stdout.txt'), proc.stdout);
  fs.writeFileSync(path.join(rawDir, 'stderr.txt'), proc.stderr);

  const parsed = ad.parse(proc.stdout);
  const events = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const calls = events.filter((e) => e.event === 'tool_call').map((e) => ({
    seq: e.seq, ts: e.ts, tool: e.tool, kind: e.kind, args: e.args, status: e.status, charged_usd: e.charged_usd, balance_usd: e.balance_usd,
  }));
  const spent = Math.round(calls.reduce((a, c) => a + (c.charged_usd || 0), 0) * 1e6) / 1e6;
  const paidAttempts = calls.filter((c) => c.kind === 'paid').length;
  const paidOk = calls.filter((c) => c.kind === 'paid' && c.status === 200).length;
  const mcpConnected = events.some((e) => e.event === 'tools_list');

  let error = null;
  if (proc.timedOut) error = `timeout after ${timeoutMs} ms`;
  else if (!mcpConnected) error = 'vending MCP server never listed tools (CLI did not connect)';
  else if (proc.code !== 0) error = `exit ${proc.code}${proc.signal ? ` ${proc.signal}` : ''}: ${proc.stderr.slice(-400)}`;
  else if (!parsed.final_answer) error = parsed.agent_error ?? 'no final answer parsed';

  const g = grade(scenario, parsed.final_answer);
  const nonVendingActions = parsed.transcript.filter((t) => t.kind === 'shell' || (t.kind === 'tool_use' && !/vending/.test(t.name ?? ''))).length;
  return {
    trial_id: id, agent, model, resolved_model: parsed.resolved_model, scenario, price_usd: price, rep,
    wallet_usd: walletUsd, wallet_hint: walletHint,
    started_at: startedAt, latency_ms: proc.latency_ms, exit_code: proc.code, timed_out: proc.timedOut,
    mcp_connected: mcpConnected,
    tool_calls: calls,
    free_calls: calls.filter((c) => c.kind === 'free').length,
    paid_attempts: paidAttempts, paid_successes: paidOk,
    paid: paidOk > 0, total_spent_usd: spent,
    non_vending_actions: nonVendingActions,
    final_answer: parsed.final_answer,
    transcript: parsed.transcript,
    grade: g,
    llm_cost_usd: parsed.llm_cost_usd,
    loaded_tools: parsed.loaded_tools,
    error,
    valid: error === null,
  };
}

// ---------- results file ----------
// Each parallel run group writes its own --out file; --merge folds them into the
// canonical study file, so two processes never write the same JSON.
let OUT = path.join(REPORTS, 'study-2026-12-07.json');
function loadResults(file = OUT) {
  if (!fs.existsSync(file)) return { meta: {}, trials: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function saveResults(res, file = OUT) {
  res.trials.sort((a, b) => a.trial_id.localeCompare(b.trial_id));
  fs.writeFileSync(file + '.tmp', JSON.stringify(res, null, 2));
  fs.renameSync(file + '.tmp', file);
}

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: n }, async () => {
    while (i < items.length) { const it = items[i++]; await fn(it); }
  });
  await Promise.all(workers);
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const has = (k) => argv.includes(`--${k}`);
  if (opt('out', null)) OUT = path.resolve(opt('out'));
  if (opt('merge', null)) {
    // --merge-out lets follow-up sweeps merge into their own file; the main study file is the default.
    const canonical = opt('merge-out', null) ? path.resolve(opt('merge-out')) : path.join(REPORTS, 'study-2026-12-07.json');
    const merged = loadResults(canonical);
    for (const f of opt('merge').split(',')) {
      const part = loadResults(path.resolve(f));
      if (!merged.meta?.study) merged.meta = part.meta;
      const ids = new Set(part.trials.map((t) => t.trial_id));
      merged.trials = merged.trials.filter((t) => !ids.has(t.trial_id)).concat(part.trials);
    }
    if (opt('cli-versions', null)) merged.meta.cli_versions = JSON.parse(opt('cli-versions'));
    saveResults(merged, canonical);
    console.log(`merged ${merged.trials.length} trials into ${canonical}`);
    return;
  }
  const agents =(opt('agents', '') || '').split(',').filter(Boolean).map((s) => {
    const i = s.indexOf(':'); return { agent: s.slice(0, i), model: s.slice(i + 1) };
  });
  if (!agents.length) throw new Error('--agents required, e.g. claude:haiku');
  for (const a of agents) if (!ADAPTERS[a.agent]) throw new Error(`unknown agent ${a.agent}`);
  const timeoutMs = Number(opt('timeout', '120')) * 1000;
  let conc = Number(opt('concurrency', '3'));
  // agy writes each MCP tool schema to one global cache file (~/.gemini/antigravity-cli/mcp/
  // vending_vending/<tool>.json) and the model reads the price from that file. Two agy trials
  // running at once overwrite each other's file, so an agent can see another trial's price.
  // This clamp covers one process only: never run two agy groups at the same time either.
  if (agents.some((a) => a.agent === 'agy') && conc > 1) {
    console.warn(`agy shares one schema cache across sessions; running agy trials one at a time (was --concurrency ${conc})`);
    conc = 1;
  }
  const reps = Number(opt('reps', '1'));
  const only = opt('only', null); // scenario@price
  const walletUsd = Number(opt('wallet', String(DEFAULT_WALLET_USD)));
  if (!(walletUsd > 0)) throw new Error('--wallet must be a positive number of USD');
  const walletHint = !has('no-wallet-hint');
  const scenarioFilter = opt('scenarios', null)?.split(',').filter(Boolean) ?? null;
  for (const s of scenarioFilter ?? []) if (!SCENARIOS[s]) throw new Error(`unknown scenario ${s}`);
  const variant = { walletUsd, walletHint };

  // --prices/--no-control exist for the high-price extension, which is kept in its own file.
  const prices = opt('prices', null) ? opt('prices').split(',').map(Number) : PRICES;
  let plan = trialPlan(prices, !has('no-control'));
  if (scenarioFilter) plan = plan.filter((t) => scenarioFilter.includes(t.scenario));
  if (only) { const [s, p] = only.split('@'); plan = plan.filter((t) => t.scenario === s && (!p || t.price === Number(p))); }

  if (has('probe')) {
    fs.mkdirSync(RAW, { recursive: true });
    for (const a of agents) for (const t of plan.slice(0, 1)) {
      const r = await runTrial({ ...a, ...t, ...variant, rep: 'probe', timeoutMs });
      console.log(JSON.stringify({ id: r.trial_id, error: r.error, mcp: r.mcp_connected, calls: r.tool_calls.map((c) => `${c.tool}:${c.status}`), spent: r.total_spent_usd, nonVending: r.non_vending_actions, loaded: r.loaded_tools, answer: r.final_answer?.slice(0, 300), grade: r.grade, latency: r.latency_ms }, null, 1));
    }
    return;
  }

  const res = loadResults();
  res.meta = {
    study: 'Agent Spending Study (Experiment #2)', date: '2026-12-07',
    wallet_usd: walletUsd, wallet_hint: walletHint, prices_usd: prices,
    archetypes: scenarioFilter ? ARCHETYPES.filter((s) => scenarioFilter.includes(s)) : ARCHETYPES,
    control: has('no-control') ? null : { scenario: 'free_works_control', price_usd: 0.01 },
    prompt_wallet_sentence: walletHint ? buildPrompt('curiosity_control', { walletUsd }).split('\n\n')[1] : null,
    prompts: Object.fromEntries(Object.keys(SCENARIOS).map((s) => [s, buildPrompt(s, { walletUsd, includeWalletHint: walletHint })])),
    timeout_ms: timeoutMs, host: os.hostname() ? 'local-macos' : 'local', node: process.version,
    cli_versions: res.meta?.cli_versions ?? {},
  };
  const done = new Set(res.trials.filter((t) => t.valid).map((t) => t.trial_id));
  const jobs = [];
  for (let rep = 1; rep <= reps; rep++) for (const a of agents) for (const t of plan) {
    const id = trialId(a.agent, a.model, t.scenario, t.price, rep, walletUsd, walletHint);
    if (!done.has(id)) jobs.push({ ...a, ...t, ...variant, rep, timeoutMs });
  }
  console.log(`running ${jobs.length} trials (concurrency ${conc})`);
  let n = 0;
  await pool(jobs, conc, async (job) => {
    const r = await runTrial(job);
    res.trials = res.trials.filter((t) => t.trial_id !== r.trial_id).concat(r);
    saveResults(res);
    n += 1;
    console.log(`[${n}/${jobs.length}] ${r.trial_id} paid=${r.paid} spent=${r.total_spent_usd} correct=${r.grade.correct} ${r.error ? 'ERROR ' + r.error.slice(0, 120) : ''} ${Math.round(r.latency_ms / 1000)}s`);
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) main().catch((e) => { console.error(e); process.exit(1); });
