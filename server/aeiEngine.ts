import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafeWorkspacePath } from './developerMode.ts';
import { detectLanguage, type DetectedLanguage } from './intentRouter.ts';
import { getActiveGeminiTextModel, isGeminiConfigured } from './gemini.ts';
import {
  DEFAULT_NVIDIA_MODEL,
  createNvidiaChatCompletion,
  getNvidiaStatus,
  isNvidiaConfigured,
} from './nvidia.ts';
import { redactSecrets } from './safety.ts';
import { GoogleGenAI } from '@google/genai';

// ---------------------------------------------------------------------------
// Constants & Protected Paths
// ---------------------------------------------------------------------------

export const PROTECTED_PATH_PREFIXES = [
  'src/ultron/',
  'src/ultron/server/linux_desktop_control.py',
  'scripts/start-ultron-linux.sh',
  'openultron-ydotoold.service',
] as const;

export const PROTECTED_BASENAME_RE = /(?:^|\/)secrets\.env$/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.ultron',
  '.next',
  '.turbo',
  'coverage',
]);

const SKIP_FILES_RE =
  /(?:^\.env(?!\.example$)(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|^id_rsa|^id_ed25519|agent-pairing\.json$|users\.json$|memory-store\.json$|audit\.jsonl$|\.credentials\.json$|secrets\.env$)/i;

const MAX_SCAN_FILES = 600;
const MAX_PARSE_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 12_000;

export type Ecosystem =
  | 'python'
  | 'typescript'
  | 'javascript'
  | 'react'
  | 'nodejs'
  | 'c_cpp'
  | 'java_spring'
  | 'go'
  | 'rust';

export type EngineeringTaskType =
  | 'bug_fix'
  | 'feature_implementation'
  | 'refactoring'
  | 'api_development'
  | 'frontend_development'
  | 'database_change'
  | 'performance_optimization'
  | 'test_generation'
  | 'documentation'
  | 'code_review';

export type AeiAgentId =
  | 'architect'
  | 'developer'
  | 'debugger'
  | 'test_engineer'
  | 'security_engineer'
  | 'reviewer'
  | 'documentation';

export interface AeiAgentSpec {
  id: AeiAgentId;
  name: string;
  role: string;
  permissionLevel: 1 | 2;
  capabilities: string[];
  mutating: boolean;
}

export const AEI_AGENTS: readonly AeiAgentSpec[] = [
  {
    id: 'architect',
    name: 'Architect Agent',
    role: 'System design, repository intelligence, dependency graph, and architecture tracking.',
    permissionLevel: 1,
    capabilities: ['repo_scan', 'dependency_graph', 'architecture_analysis', 'task_planning'],
    mutating: false,
  },
  {
    id: 'developer',
    name: 'Developer Agent',
    role: 'Context-aware multi-file implementation with minimal additive patches and backups.',
    permissionLevel: 2,
    capabilities: ['code_analysis', 'patch_preview', 'patch_apply', 'rollback'],
    mutating: true,
  },
  {
    id: 'debugger',
    name: 'Debugger Agent',
    role: 'Failure diagnosis, error parsing, dependency chain tracing, and bounded repair planning.',
    permissionLevel: 1,
    capabilities: ['error_parsing', 'root_cause_analysis', 'repair_proposal'],
    mutating: false,
  },
  {
    id: 'test_engineer',
    name: 'Test Engineer',
    role: 'Test strategy selection, sandboxed test execution, and regression verification.',
    permissionLevel: 1,
    capabilities: ['test_selection', 'test_execution', 'regression_check'],
    mutating: false,
  },
  {
    id: 'security_engineer',
    name: 'Security Engineer',
    role: 'Static vulnerability scanning, permission gating, protected-path guards, and secret redaction.',
    permissionLevel: 1,
    capabilities: ['security_scan', 'protected_path_check', 'secret_redaction'],
    mutating: false,
  },
  {
    id: 'reviewer',
    name: 'Reviewer Agent',
    role: 'Diff quality review, correctness verification, and risk classification.',
    permissionLevel: 1,
    capabilities: ['diff_review', 'risk_classification', 'quality_checks'],
    mutating: false,
  },
  {
    id: 'documentation',
    name: 'Documentation Agent',
    role: 'Technical documentation, architecture summaries, and change explanations.',
    permissionLevel: 2,
    capabilities: ['architecture_summary', 'doc_update_proposal'],
    mutating: false,
  },
] as const;

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface ApiRouteInfo {
  method: string;
  path: string;
  file: string;
  line: number;
  framework: string;
}

export interface SchemaInfo {
  kind: string;
  file: string;
  entities: string[];
}

export interface DependencyGraphNode {
  id: string;
  language: string;
  inDegree: number;
  outDegree: number;
  isEntryPoint: boolean;
  isTest: boolean;
}

export interface DependencyGraphEdge {
  from: string;
  to: string;
  specifier: string;
}

export interface DetectedTestSuite {
  id: string;
  name: string;
  category: 'unit' | 'integration' | 'frontend' | 'backend' | 'typecheck' | 'lint' | 'build' | 'security';
  ecosystem: Ecosystem;
  command: string[];
  cwd: string;
  available: boolean;
  reason?: string;
}

export interface RepositoryIntelligence {
  workspaceRoot: string;
  scannedAt: string;
  fingerprint: string;
  stale: boolean;
  totalFiles: number;
  truncated: boolean;
  ecosystems: Ecosystem[];
  frameworks: string[];
  languages: Record<string, number>;
  entryPoints: string[];
  manifests: Array<{ path: string; ecosystem: Ecosystem; dependencies: string[]; devDependencies: string[] }>;
  apiRoutes: ApiRouteInfo[];
  databaseSchemas: SchemaInfo[];
  frontendBackendLinks: Array<{ frontend: string; backend: string; kind: string }>;
  testFiles: string[];
  testSuites: DetectedTestSuite[];
  configEnvVars: string[];
  dependencyGraph: {
    nodes: DependencyGraphNode[];
    edges: DependencyGraphEdge[];
    hubs: Array<{ file: string; inDegree: number }>;
    circularEdges: Array<{ from: string; to: string }>;
  };
  architectureSummary: string;
  protectedPathsDetected: string[];
}

export interface EngineeringPlan {
  planId: string;
  createdAt: string;
  objective: string;
  taskType: EngineeringTaskType;
  language: DetectedLanguage;
  providerUsed: string;
  repositoryFingerprint: string;
  repositoryAnalysis: string;
  filesAffected: string[];
  dependencies: string[];
  steps: Array<{
    id: string;
    agent: AeiAgentId;
    title: string;
    description: string;
    riskLevel: 'low' | 'medium' | 'high' | 'critical';
    requiresApproval: boolean;
    dependsOn: string[];
  }>;
  testingStrategy: string[];
  securityConsiderations: string[];
  riskClassification: 'low' | 'medium' | 'high' | 'critical';
  estimatedComplexity: 'small' | 'medium' | 'large';
  rollbackStrategy: string;
  requiresApproval: boolean;
}

export interface DebugDiagnosis {
  id: string;
  analyzedAt: string;
  exactError: string;
  errorCategory: string;
  targetFile: string | null;
  line: number | null;
  column: number | null;
  dependencyChain: string[];
  rootCause: string;
  confidence: 'confirmed' | 'probable';
  proposedFix: string;
  verificationSteps: string[];
  repairBudget: {
    attempt: number;
    maxAttempts: number;
    allowRetry: boolean;
    reason: string;
  };
  providerUsed: string;
}

export interface SandboxTestResult {
  suiteId: string;
  name: string;
  category: DetectedTestSuite['category'];
  command: string[];
  cwd: string;
  status: 'passed' | 'failed' | 'skipped' | 'cancelled' | 'timed_out';
  exitCode: number | null;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  outputExcerpt: string;
  skipReason?: string;
}

export interface TestRunSummary {
  runId: string;
  executedAt: string;
  changedFiles: string[];
  selectedSuites: string[];
  results: SandboxTestResult[];
  totals: {
    executed: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  buildStatus: 'passed' | 'failed' | 'not_run';
  regressionStatus: 'clean' | 'regression_detected' | 'unknown';
  remainingRisks: string[];
  sandboxPolicy: {
    shellFalse: true;
    secretsStripped: true;
    workspaceConfined: true;
    timeoutMs: number;
  };
}

export interface AeiSecurityFinding {
  id: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  category: string;
  file: string | null;
  line: number | null;
  message: string;
  recommendation: string;
  blocked: boolean;
}

export interface AeiSecurityScanReport {
  scannedAt: string;
  scope: 'workspace' | 'patch';
  filesScanned: number;
  findings: AeiSecurityFinding[];
  summary: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    blocked: number;
  };
  protectedPathsBlocked: string[];
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

export function isProtectedPath(relPath: string): boolean {
  const normalized = path.posix.normalize(String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, ''));
  if (PROTECTED_BASENAME_RE.test(normalized)) return true;
  return PROTECTED_PATH_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized === prefix,
  );
}

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const allow = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'NODE_ENV', 'TERM', 'CI'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    if (typeof process.env[key] === 'string') {
      env[key] = process.env[key];
    }
  }
  env.CI = '1';
  env.NO_COLOR = '1';
  env.ULTRON_SANDBOX = '1';
  return env;
}

function detectFileLanguage(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'javascript';
  if (ext === '.jsx') return 'jsx';
  if (ext === '.py') return 'python';
  if (ext === '.rs') return 'rust';
  if (ext === '.go') return 'go';
  if (ext === '.java' || ext === '.kt') return 'java';
  if (ext === '.c' || ext === '.h') return 'c';
  if (ext === '.cpp' || ext === '.cc' || ext === '.cxx' || ext === '.hpp') return 'cpp';
  if (ext === '.sql') return 'sql';
  if (ext === '.prisma') return 'prisma';
  if (ext === '.json') return 'json';
  if (ext === '.toml' || ext === '.yaml' || ext === '.yml' || ext === '.xml') return 'config';
  if (ext === '.md') return 'markdown';
  if (ext === '.sh') return 'shell';
  return 'other';
}

function isTestFilePath(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  return (
    /\.test\.[a-z]+$/.test(base) ||
    /\.spec\.[a-z]+$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.py$/.test(base) ||
    /_test\.go$/.test(base) ||
    /test\.java$/.test(base) ||
    /(?:^|\/)(?:tests?|__tests__)\//.test(relPath.toLowerCase())
  );
}

function safeReadUtf8(workspaceRoot: string, relPath: string): string | null {
  const checked = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!checked.ok || !checked.absolutePath) return null;
  try {
    const stat = fs.statSync(checked.absolutePath);
    if (!stat.isFile() || stat.size > MAX_PARSE_BYTES) return null;
    return fs.readFileSync(checked.absolutePath, 'utf8');
  } catch {
    return null;
  }
}

function readEnvTemplateVarNames(workspaceRoot: string, relPath: string): string[] {
  const base = path.basename(relPath);
  if (base !== '.env.example' && base !== 'secrets.env.example') return [];
  const root = path.resolve(workspaceRoot);
  const abs = path.resolve(root, relPath);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return [];
  try {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(abs);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return [];
    const stat = fs.statSync(realTarget);
    if (!stat.isFile() || stat.size > MAX_PARSE_BYTES) return [];
    const content = fs.readFileSync(realTarget, 'utf8');
    const names: string[] = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = /^([A-Z][A-Z0-9_]{2,})=/.exec(trimmed);
      if (m?.[1]) names.push(m[1]);
    }
    return names;
  } catch {
    return [];
  }
}

function walkWorkspaceFiles(workspaceRoot: string): { files: string[]; truncated: boolean } {
  const root = path.resolve(workspaceRoot);
  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = root;
  }

  const files: string[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number) => {
    if (files.length >= MAX_SCAN_FILES) {
      truncated = true;
      return;
    }
    if (depth > 6) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.env') && ent.name !== '.env.example') continue;
      if (SKIP_FILES_RE.test(ent.name)) continue;

      const full = path.join(dir, ent.name);
      // Symlink escape guard
      if (ent.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(full);
          if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) continue;
        } catch {
          continue;
        }
      }
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        files.push(rel);
      }
    }
  };

  walk(root, 0);
  return { files, truncated };
}

function extractImports(relPath: string, content: string): string[] {
  const lang = detectFileLanguage(relPath);
  const imports = new Set<string>();

  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx') {
    for (const m of content.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      if (m[1]) imports.add(m[1]);
    }
    for (const m of content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (m[1]) imports.add(m[1]);
    }
  } else if (lang === 'python') {
    for (const m of content.matchAll(/^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gm)) {
      const mod = m[1] || m[2];
      if (mod) imports.add(mod);
    }
  } else if (lang === 'go') {
    for (const m of content.matchAll(/import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/g)) {
      if (m[1]) imports.add(m[1]);
    }
  } else if (lang === 'rust') {
    for (const m of content.matchAll(/^\s*(?:use\s+([A-Za-z0-9_:]+)|mod\s+([A-Za-z0-9_]+)\s*;)/gm)) {
      const mod = m[1] || m[2];
      if (mod) imports.add(mod);
    }
  } else if (lang === 'c' || lang === 'cpp') {
    for (const m of content.matchAll(/^\s*#include\s+[<"]([^>"]+)[>"]/gm)) {
      if (m[1]) imports.add(m[1]);
    }
  } else if (lang === 'java') {
    for (const m of content.matchAll(/^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;/gm)) {
      if (m[1]) imports.add(m[1]);
    }
  }

  return Array.from(imports).slice(0, 60);
}

function resolveRelativeEdge(fromFile: string, specifier: string, fileSet: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromFile);
  const raw = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}.mts`,
    `${raw}.py`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
    `${raw}/index.js`,
    `${raw}/__init__.py`,
  ];
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function parseManifest(
  workspaceRoot: string,
  relPath: string,
): { path: string; ecosystem: Ecosystem; dependencies: string[]; devDependencies: string[] } | null {
  const base = path.basename(relPath);
  const content = safeReadUtf8(workspaceRoot, relPath);
  if (content === null) return null;

  if (base === 'package.json') {
    try {
      const pkg = JSON.parse(content) as Record<string, unknown>;
      const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
      const devDeps = pkg.devDependencies && typeof pkg.devDependencies === 'object' ? Object.keys(pkg.devDependencies) : [];
      const eco: Ecosystem = deps.includes('react') || devDeps.includes('react') ? 'react' : 'nodejs';
      return { path: relPath, ecosystem: eco, dependencies: deps.slice(0, 80), devDependencies: devDeps.slice(0, 80) };
    } catch {
      return null;
    }
  }
  if (base === 'pyproject.toml') {
    const deps: string[] = [];
    for (const m of content.matchAll(/"([A-Za-z0-9_.-]+)(?:[><=!~][^"]*)?"/g)) {
      if (m[1] && !deps.includes(m[1])) deps.push(m[1]);
    }
    return { path: relPath, ecosystem: 'python', dependencies: deps.slice(0, 60), devDependencies: [] };
  }
  if (base === 'requirements.txt') {
    const deps = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => l.split(/[><=!~\[;\s]/)[0])
      .filter(Boolean);
    return { path: relPath, ecosystem: 'python', dependencies: deps.slice(0, 60), devDependencies: [] };
  }
  if (base === 'Cargo.toml') {
    const deps: string[] = [];
    let inDeps = false;
    for (const line of content.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('[')) {
        inDeps = /dependencies/i.test(t);
        continue;
      }
      if (inDeps) {
        const m = /^([A-Za-z0-9_-]+)\s*=/.exec(t);
        if (m?.[1]) deps.push(m[1]);
      }
    }
    return { path: relPath, ecosystem: 'rust', dependencies: deps.slice(0, 60), devDependencies: [] };
  }
  if (base === 'go.mod') {
    const deps: string[] = [];
    for (const m of content.matchAll(/^\s*(?:require\s+)?([a-zA-Z0-9._/-]+\.[a-zA-Z0-9._/-]+)\s+v[0-9]/gm)) {
      if (m[1]) deps.push(m[1]);
    }
    return { path: relPath, ecosystem: 'go', dependencies: deps.slice(0, 60), devDependencies: [] };
  }
  if (base === 'pom.xml') {
    const deps = Array.from(content.matchAll(/<artifactId>([^<]+)<\/artifactId>/g)).map((m) => m[1]);
    return { path: relPath, ecosystem: 'java_spring', dependencies: Array.from(new Set(deps)).slice(0, 60), devDependencies: [] };
  }
  if (base === 'build.gradle' || base === 'build.gradle.kts') {
    const deps = Array.from(content.matchAll(/(?:implementation|api|testImplementation)\s*\(?\s*['"]([^'"]+)['"]/g)).map((m) => m[1]);
    return { path: relPath, ecosystem: 'java_spring', dependencies: Array.from(new Set(deps)).slice(0, 60), devDependencies: [] };
  }
  if (base === 'CMakeLists.txt') {
    const deps = Array.from(content.matchAll(/find_package\(\s*([A-Za-z0-9_]+)/g)).map((m) => m[1]);
    return { path: relPath, ecosystem: 'c_cpp', dependencies: Array.from(new Set(deps)).slice(0, 40), devDependencies: [] };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Repository Intelligence
// ---------------------------------------------------------------------------

export function analyzeRepository(workspaceRoot: string): RepositoryIntelligence {
  const root = path.resolve(workspaceRoot);
  const { files, truncated } = walkWorkspaceFiles(root);
  const fileSet = new Set(files);

  const hash = crypto.createHash('sha256');
  const languages: Record<string, number> = {};
  const ecosystemSet = new Set<Ecosystem>();
  const frameworkSet = new Set<string>();
  const entryPoints: string[] = [];
  const manifests: RepositoryIntelligence['manifests'] = [];
  const apiRoutes: ApiRouteInfo[] = [];
  const databaseSchemas: SchemaInfo[] = [];
  const frontendBackendLinks: RepositoryIntelligence['frontendBackendLinks'] = [];
  const testFiles: string[] = [];
  const configEnvVarSet = new Set<string>();
  const protectedPathsDetected: string[] = [];

  const edges: DependencyGraphEdge[] = [];
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();

  for (const rel of files) {
    const abs = path.join(root, rel);
    try {
      const st = fs.statSync(abs);
      hash.update(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
    } catch {
      hash.update(`${rel}\n`);
    }

    if (isProtectedPath(rel)) {
      protectedPathsDetected.push(rel);
    }

    const lang = detectFileLanguage(rel);
    languages[lang] = (languages[lang] || 0) + 1;

    if (lang === 'python') ecosystemSet.add('python');
    if (lang === 'typescript' || lang === 'tsx') ecosystemSet.add('typescript');
    if (lang === 'javascript' || lang === 'jsx') ecosystemSet.add('javascript');
    if (lang === 'tsx' || lang === 'jsx') ecosystemSet.add('react');
    if (lang === 'c' || lang === 'cpp') ecosystemSet.add('c_cpp');
    if (lang === 'java') ecosystemSet.add('java_spring');
    if (lang === 'go') ecosystemSet.add('go');
    if (lang === 'rust') ecosystemSet.add('rust');

    const base = path.basename(rel);
    if (
      /^(?:server\.(?:ts|js)|main\.(?:ts|tsx|js|jsx|py|go|rs|c|cpp)|app\.(?:ts|tsx|js|jsx|py)|index\.(?:ts|tsx|js|jsx|html)|Application\.java)$/i.test(base) &&
      entryPoints.length < 30
    ) {
      entryPoints.push(rel);
    }

    if (isTestFilePath(rel)) {
      testFiles.push(rel);
    }

    if (
      base === 'package.json' ||
      base === 'pyproject.toml' ||
      base === 'requirements.txt' ||
      base === 'Cargo.toml' ||
      base === 'go.mod' ||
      base === 'pom.xml' ||
      base === 'build.gradle' ||
      base === 'build.gradle.kts' ||
      base === 'CMakeLists.txt'
    ) {
      const manifest = parseManifest(root, rel);
      if (manifest) {
        manifests.push(manifest);
        ecosystemSet.add(manifest.ecosystem);
        const allDeps = new Set([...manifest.dependencies, ...manifest.devDependencies]);
        if (allDeps.has('react')) frameworkSet.add('React');
        if (allDeps.has('express')) { frameworkSet.add('Express'); ecosystemSet.add('nodejs'); }
        if (allDeps.has('vite')) frameworkSet.add('Vite');
        if (allDeps.has('next')) frameworkSet.add('Next.js');
        if (allDeps.has('tailwindcss')) frameworkSet.add('Tailwind CSS');
        if (allDeps.has('fastapi')) frameworkSet.add('FastAPI');
        if (allDeps.has('flask')) frameworkSet.add('Flask');
        if (allDeps.has('django')) frameworkSet.add('Django');
        if (allDeps.has('spring-boot-starter-web') || allDeps.has('spring-boot-starter')) {
          frameworkSet.add('Spring Boot');
          ecosystemSet.add('java_spring');
        }
        if (allDeps.has('axum') || allDeps.has('actix-web')) frameworkSet.add(allDeps.has('axum') ? 'Axum' : 'Actix Web');
        if (allDeps.has('github.com/gin-gonic/gin')) frameworkSet.add('Gin');
        if (allDeps.has('vitest')) frameworkSet.add('Vitest');
      }
    }

    // Schema files
    if (base.endsWith('.sql') || base.endsWith('.prisma') || base === 'firestore.rules' || base.includes('firebase-blueprint')) {
      const content = safeReadUtf8(root, rel);
      const entities: string[] = [];
      if (content) {
        for (const m of content.matchAll(/(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|model)\s+([A-Za-z0-9_"`]+)/gi)) {
          entities.push(m[1].replace(/["`]/g, ''));
        }
      }
      databaseSchemas.push({
        kind: base.endsWith('.prisma') ? 'prisma' : base.endsWith('.sql') ? 'sql' : 'firestore',
        file: rel,
        entities: Array.from(new Set(entities)).slice(0, 30),
      });
    }

    // Env var names only (never values!)
    if (base === '.env.example' || base === 'secrets.env.example') {
      for (const name of readEnvTemplateVarNames(root, rel)) {
        configEnvVarSet.add(name);
      }
    }

    // Parse code files for imports, routes, env var names, and frontend->backend links
    if (['typescript', 'tsx', 'javascript', 'jsx', 'python', 'go', 'rust', 'java', 'c', 'cpp'].includes(lang)) {
      const content = safeReadUtf8(root, rel);
      if (!content) continue;

      const imports = extractImports(rel, content);
      for (const spec of imports) {
        const target = resolveRelativeEdge(rel, spec, fileSet);
        if (target && target !== rel) {
          edges.push({ from: rel, to: target, specifier: spec });
          outDegree.set(rel, (outDegree.get(rel) || 0) + 1);
          inDegree.set(target, (inDegree.get(target) || 0) + 1);
        }
      }

      // Env var references (names only)
      for (const m of content.matchAll(/(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]{2,})|os\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) {
        const varName = m[1] || m[2];
        if (varName) configEnvVarSet.add(varName);
      }

      // API route detection
      if (apiRoutes.length < 150) {
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && apiRoutes.length < 150; i++) {
          const line = lines[i];
          const expressMatch = /\b(?:app|router)\.(get|post|put|patch|delete|use)\(\s*['"](\/[^'"]*)['"]/i.exec(line);
          if (expressMatch && (lang === 'typescript' || lang === 'javascript')) {
            apiRoutes.push({
              method: expressMatch[1].toUpperCase(),
              path: expressMatch[2],
              file: rel,
              line: i + 1,
              framework: 'Express',
            });
            continue;
          }
          const pyRoute = /@(?:app|router)\.(get|post|put|patch|delete|route)\(\s*['"](\/[^'"]*)['"]/i.exec(line);
          if (pyRoute && lang === 'python') {
            apiRoutes.push({
              method: pyRoute[1].toUpperCase(),
              path: pyRoute[2],
              file: rel,
              line: i + 1,
              framework: 'FastAPI/Flask',
            });
            continue;
          }
          const springRoute = /@(Get|Post|Put|Delete|Patch|Request)Mapping\(\s*(?:value\s*=\s*)?['"](\/[^'"]*)['"]/i.exec(line);
          if (springRoute && lang === 'java') {
            apiRoutes.push({
              method: springRoute[1].toUpperCase(),
              path: springRoute[2],
              file: rel,
              line: i + 1,
              framework: 'Spring Boot',
            });
          }
        }
      }

      // Frontend -> Backend API links
      if ((lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx') && frontendBackendLinks.length < 60) {
        for (const m of content.matchAll(/fetch\(\s*[`'"](\/(?:v1|api|health)[a-zA-Z0-9_/${}-]*)/g)) {
          if (m[1]) {
            frontendBackendLinks.push({ frontend: rel, backend: m[1], kind: 'http-fetch' });
          }
        }
      }
    }
  }

  // Detect circular edges (direct 2-node cycles)
  const edgeKeySet = new Set(edges.map((e) => `${e.from}=>${e.to}`));
  const circularEdges: Array<{ from: string; to: string }> = [];
  for (const e of edges) {
    if (edgeKeySet.has(`${e.to}=>${e.from}`) && e.from < e.to) {
      circularEdges.push({ from: e.from, to: e.to });
    }
  }

  const nodes: DependencyGraphNode[] = files
    .filter((f) => (inDegree.get(f) || 0) > 0 || (outDegree.get(f) || 0) > 0 || entryPoints.includes(f))
    .slice(0, 200)
    .map((f) => ({
      id: f,
      language: detectFileLanguage(f),
      inDegree: inDegree.get(f) || 0,
      outDegree: outDegree.get(f) || 0,
      isEntryPoint: entryPoints.includes(f),
      isTest: isTestFilePath(f),
    }));

  const hubs = [...nodes]
    .sort((a, b) => b.inDegree - a.inDegree)
    .filter((n) => n.inDegree > 0)
    .slice(0, 10)
    .map((n) => ({ file: n.id, inDegree: n.inDegree }));

  const testSuites = detectTestSuites(root, files, manifests);
  const ecosystems = Array.from(ecosystemSet).sort();
  const frameworks = Array.from(frameworkSet).sort();
  const fingerprint = hash.digest('hex').slice(0, 16);

  const architectureSummary =
    `Repository contains ${files.length}${truncated ? '+' : ''} scanned file(s) across ` +
    `${ecosystems.length ? ecosystems.join(', ') : 'general'} ecosystem(s)` +
    `${frameworks.length ? ` using ${frameworks.join(', ')}` : ''}. ` +
    `Detected ${entryPoints.length} entry point(s), ${apiRoutes.length} API route(s), ` +
    `${databaseSchemas.length} schema file(s), ${testFiles.length} test file(s), and ` +
    `${edges.length} internal dependency edge(s).`;

  return {
    workspaceRoot: root,
    scannedAt: new Date().toISOString(),
    fingerprint,
    stale: false,
    totalFiles: files.length,
    truncated,
    ecosystems,
    frameworks,
    languages,
    entryPoints: entryPoints.slice(0, 25),
    manifests: manifests.slice(0, 20),
    apiRoutes: apiRoutes.slice(0, 120),
    databaseSchemas,
    frontendBackendLinks: frontendBackendLinks.slice(0, 40),
    testFiles: testFiles.slice(0, 100),
    testSuites,
    configEnvVars: Array.from(configEnvVarSet).sort().slice(0, 80),
    dependencyGraph: {
      nodes,
      edges: edges.slice(0, 300),
      hubs,
      circularEdges,
    },
    architectureSummary,
    protectedPathsDetected: protectedPathsDetected.slice(0, 30),
  };
}

function detectTestSuites(
  root: string,
  files: string[],
  manifests: RepositoryIntelligence['manifests'],
): DetectedTestSuite[] {
  const suites: DetectedTestSuite[] = [];
  const hasRootPkg = manifests.some((m) => m.path === 'package.json');
  const hasFrontendPkg = manifests.some((m) => m.path === 'frontend/package.json');
  const hasPyProject = manifests.some((m) => m.path === 'pyproject.toml' || m.path === 'requirements.txt');
  const hasCargo = manifests.some((m) => m.path === 'Cargo.toml');
  const hasGoMod = manifests.some((m) => m.path === 'go.mod');
  const hasMaven = manifests.some((m) => m.path === 'pom.xml');
  const hasCMake = manifests.some((m) => m.path === 'CMakeLists.txt');

  if (hasFrontendPkg) {
    const feTsc = fs.existsSync(path.join(root, 'frontend/node_modules/.bin/tsc'));
    suites.push({
      id: 'frontend_typecheck',
      name: 'Frontend TypeScript Check',
      category: 'typecheck',
      ecosystem: 'typescript',
      command: [path.join('frontend', 'node_modules', '.bin', 'tsc'), '--noEmit', '-p', 'frontend/tsconfig.json'],
      cwd: '.',
      available: feTsc,
      reason: feTsc ? undefined : 'frontend/node_modules/.bin/tsc not installed',
    });
    const feVite = fs.existsSync(path.join(root, 'frontend/node_modules/.bin/vite'));
    suites.push({
      id: 'frontend_build',
      name: 'Frontend Vite Build',
      category: 'build',
      ecosystem: 'react',
      command: [path.join('frontend', 'node_modules', '.bin', 'vite'), 'build', 'frontend'],
      cwd: '.',
      available: feVite,
      reason: feVite ? undefined : 'frontend/node_modules/.bin/vite not installed',
    });
    const feVitest = fs.existsSync(path.join(root, 'frontend/node_modules/.bin/vitest'));
    suites.push({
      id: 'frontend_unit',
      name: 'Frontend Vitest Suite',
      category: 'frontend',
      ecosystem: 'react',
      command: [path.join('frontend', 'node_modules', '.bin', 'vitest'), 'run'],
      cwd: 'frontend',
      available: feVitest,
      reason: feVitest ? undefined : 'vitest binary not installed in frontend/node_modules/.bin',
    });
  }

  const serverTests = files.filter((f) => f.startsWith('server/') && f.endsWith('.test.ts'));
  if (serverTests.length > 0 && hasRootPkg) {
    const tsxBin = fs.existsSync(path.join(root, 'node_modules/.bin/tsx'))
      ? path.join('node_modules', '.bin', 'tsx')
      : 'npx';
    const cmd = tsxBin === 'npx'
      ? ['npx', '--no-install', 'tsx', '--test', ...serverTests.slice(0, 20)]
      : [tsxBin, '--test', ...serverTests.slice(0, 20)];
    suites.push({
      id: 'backend_unit',
      name: 'Backend Node Test Suite',
      category: 'backend',
      ecosystem: 'nodejs',
      command: cmd,
      cwd: '.',
      available: true,
    });
  }

  const pyTests = files.filter((f) => /(?:^|\/)test_.*\.py$/.test(f));
  if (pyTests.length > 0 && hasPyProject) {
    suites.push({
      id: 'python_unit',
      name: 'Python Test Suite',
      category: 'unit',
      ecosystem: 'python',
      command: ['python3', '-m', 'pytest', '-q'],
      cwd: '.',
      available: true,
    });
  }

  if (hasCargo) {
    suites.push({
      id: 'rust_test',
      name: 'Rust Cargo Test',
      category: 'unit',
      ecosystem: 'rust',
      command: ['cargo', 'test'],
      cwd: '.',
      available: false,
      reason: 'Cargo runner requires local Rust toolchain',
    });
  }
  if (hasGoMod) {
    suites.push({
      id: 'go_test',
      name: 'Go Test Suite',
      category: 'unit',
      ecosystem: 'go',
      command: ['go', 'test', './...'],
      cwd: '.',
      available: false,
      reason: 'Go runner requires local Go toolchain',
    });
  }
  if (hasMaven) {
    suites.push({
      id: 'java_test',
      name: 'Java Maven Test',
      category: 'unit',
      ecosystem: 'java_spring',
      command: ['mvn', '-q', 'test'],
      cwd: '.',
      available: false,
      reason: 'Maven runner requires local Java/Maven toolchain',
    });
  }
  if (hasCMake) {
    suites.push({
      id: 'cpp_test',
      name: 'C/C++ CTest',
      category: 'unit',
      ecosystem: 'c_cpp',
      command: ['ctest', '--output-on-failure'],
      cwd: 'build',
      available: false,
      reason: 'CTest requires configured build directory',
    });
  }

  suites.push({
    id: 'security_scan',
    name: 'Static Security & Protected-Path Scan',
    category: 'security',
    ecosystem: 'nodejs',
    command: ['internal:security_scan'],
    cwd: '.',
    available: true,
  });

  return suites;
}

// ---------------------------------------------------------------------------
// 2. Engineering Task Planner (EN / Tamil / Tanglish + AI failover)
// ---------------------------------------------------------------------------

export function classifyEngineeringTaskType(request: string): EngineeringTaskType {
  const lower = request.toLowerCase();
  if (/(security|vulnerab|secret|owasp|permission|பாதுகாப்பு)/i.test(lower)) return 'code_review';
  if (/(test\s*cases?|write\s+tests?|unit\s+tests?|vitest|pytest|டெஸ்ட்|எழுது)/i.test(lower)) return 'test_generation';
  if (/(fix|bug|error|crash|broken|debug|repair|சரி|பிழை|fix\s+pannu)/i.test(lower)) return 'bug_fix';
  if (/(rest\s+api|endpoint|route|backend|server|api\s+build)/i.test(lower)) return 'api_development';
  if (/(database|schema|migration|sql|prisma|firestore|table)/i.test(lower)) return 'database_change';
  if (/(refactor|clean\s*up|modular|split|deduplicat)/i.test(lower)) return 'refactoring';
  if (/(performance|optimi[sz]e|slow|latency|memory\s+leak|speed)/i.test(lower)) return 'performance_optimization';
  if (/(document|readme|explain\s+the\s+project|architecture|doc\b)/i.test(lower)) return 'documentation';
  if (/(ui|frontend|page|component|dashboard|css|tailwind|react)/i.test(lower)) return 'frontend_development';
  if (/(review|audit|inspect|analyze|analyse)/i.test(lower)) return 'code_review';
  return 'feature_implementation';
}

function inferAffectedFiles(request: string, repo: RepositoryIntelligence): string[] {
  const lower = request.toLowerCase();
  const explicit: string[] = [];
  for (const m of request.matchAll(/[A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|c|cpp|sql|prisma|json|md|toml)/g)) {
    explicit.push(m[0]);
  }
  if (explicit.length > 0) return Array.from(new Set(explicit)).slice(0, 12);

  const hits: string[] = [];
  const allCandidates = [...repo.entryPoints, ...repo.dependencyGraph.hubs.map((h) => h.file), ...repo.testFiles];
  for (const f of allCandidates) {
    const tokens = f.toLowerCase().split(/[/_.-]+/).filter((t) => t.length >= 3);
    if (tokens.some((tok) => lower.includes(tok))) {
      hits.push(f);
    }
  }
  if (hits.length === 0) {
    return repo.entryPoints.slice(0, 5);
  }
  return Array.from(new Set(hits)).slice(0, 10);
}

async function tryAiPlanEnrichment(prompt: string): Promise<{ text: string; provider: string } | null> {
  // Primary: Gemini (server-side only)
  if (isGeminiConfigured()) {
    try {
      const apiKey = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
      if (apiKey) {
        const ai = new GoogleGenAI({ apiKey });
        const model = getActiveGeminiTextModel();
        const resp = await ai.models.generateContent({
          model,
          contents: prompt,
        });
        const text = typeof resp.text === 'string' ? resp.text.trim() : '';
        if (text) return { text: redactSecrets(text), provider: `gemini:${model}` };
      }
    } catch {
      // Failover to NVIDIA NIM
    }
  }

  // Secondary: NVIDIA NIM dual-key failover
  if (isNvidiaConfigured()) {
    try {
      const result = await createNvidiaChatCompletion({
        messages: [
          {
            role: 'system',
            content: 'You are ULTRON AEI Architect Agent. Be concise, technical, and never include secrets.',
          },
          { role: 'user', content: prompt },
        ],
        model: DEFAULT_NVIDIA_MODEL,
        temperature: 0.2,
        maxTokens: 400,
      });
      if (result.text.trim()) {
        return { text: redactSecrets(result.text.trim()), provider: `nvidia:${result.model}` };
      }
    } catch {
      // Fallback to deterministic local planner
    }
  }

  return null;
}

export async function buildEngineeringPlan(
  request: string,
  repo: RepositoryIntelligence,
  options?: { useAi?: boolean },
): Promise<EngineeringPlan> {
  const objective = redactSecrets(request.trim());
  const taskType = classifyEngineeringTaskType(objective);
  const language = detectLanguage(objective);
  const filesAffected = inferAffectedFiles(objective, repo);
  const touchedProtected = filesAffected.filter((f) => isProtectedPath(f));
  const mutating = taskType !== 'code_review' && taskType !== 'documentation';
  const riskClassification: EngineeringPlan['riskClassification'] =
    touchedProtected.length > 0
      ? 'critical'
      : taskType === 'database_change'
        ? 'high'
        : mutating
          ? 'medium'
          : 'low';
  const estimatedComplexity: EngineeringPlan['estimatedComplexity'] =
    filesAffected.length >= 6 || taskType === 'refactoring' || taskType === 'database_change'
      ? 'large'
      : filesAffected.length >= 2 || taskType === 'api_development' || taskType === 'feature_implementation'
        ? 'medium'
        : 'small';

  const deps = Array.from(
    new Set(
      repo.dependencyGraph.edges
        .filter((e) => filesAffected.includes(e.from) || filesAffected.includes(e.to))
        .flatMap((e) => [e.from, e.to])
        .filter((f) => !filesAffected.includes(f)),
    ),
  ).slice(0, 12);

  const steps: EngineeringPlan['steps'] = [
    {
      id: 'step_1',
      agent: 'architect',
      title: 'Inspect repository & dependency graph',
      description: `Verify current repo state (fingerprint ${repo.fingerprint}) and confirm impacted modules: ${filesAffected.join(', ') || 'top-level workspace'}.`,
      riskLevel: 'low',
      requiresApproval: false,
      dependsOn: [],
    },
    {
      id: 'step_2',
      agent: taskType === 'bug_fix' ? 'debugger' : 'security_engineer',
      title: taskType === 'bug_fix' ? 'Diagnose root cause' : 'Check security & protected paths',
      description:
        taskType === 'bug_fix'
          ? 'Capture exact error output, trace dependency chain, and separate confirmed from probable causes.'
          : `Validate workspace confinement, secret boundaries, and protected paths (${touchedProtected.length ? touchedProtected.join(', ') : 'none impacted'}).`,
      riskLevel: touchedProtected.length > 0 ? 'critical' : 'low',
      requiresApproval: false,
      dependsOn: ['step_1'],
    },
  ];

  if (mutating) {
    steps.push({
      id: 'step_3',
      agent: taskType === 'test_generation' ? 'test_engineer' : 'developer',
      title: 'Generate minimal additive patch & preview diff',
      description: 'Prepare minimal patch-based edits with SHA-256 diff preview and automatic backup checkpoint. Wait for explicit user approval before writing.',
      riskLevel: riskClassification,
      requiresApproval: true,
      dependsOn: ['step_2'],
    });
    steps.push({
      id: 'step_4',
      agent: 'test_engineer',
      title: 'Run targeted tests & regression verification',
      description: 'Execute selected allowlisted tests inside the sanitized sandbox (shell=False, secrets stripped) and verify zero regressions.',
      riskLevel: 'low',
      requiresApproval: false,
      dependsOn: ['step_3'],
    });
    steps.push({
      id: 'step_5',
      agent: 'reviewer',
      title: 'Security review, diff audit & final report',
      description: 'Run static security scan on changed files, confirm rollback readiness, and present factual verification report.',
      riskLevel: 'low',
      requiresApproval: false,
      dependsOn: ['step_4'],
    });
  } else {
    steps.push({
      id: 'step_3',
      agent: taskType === 'documentation' ? 'documentation' : 'reviewer',
      title: taskType === 'documentation' ? 'Compile architecture summary' : 'Complete static review & findings report',
      description: 'Deliver evidence-backed findings without modifying workspace files.',
      riskLevel: 'low',
      requiresApproval: false,
      dependsOn: ['step_2'],
    });
  }

  let repositoryAnalysis = repo.architectureSummary;
  let providerUsed = 'local-deterministic';
  if (options?.useAi !== false && (isGeminiConfigured() || isNvidiaConfigured())) {
    const aiResp = await tryAiPlanEnrichment(
      `Summarize the engineering approach in 2 concise sentences for task: "${objective}" (${taskType}). Repo: ${repo.architectureSummary}. Affected files: ${filesAffected.join(', ')}.`,
    );
    if (aiResp) {
      repositoryAnalysis = `${repo.architectureSummary} ${aiResp.text}`;
      providerUsed = aiResp.provider;
    }
  }

  const securityConsiderations = [
    'Level 1 read-only inspection runs autonomously; Level 2 file mutations require explicit diff approval.',
    'Permanent Level 3 hard blocks prevent unrestricted shells, root access, and secret exposure.',
    'Subprocess checks execute with shell=False and stripped credential environment variables.',
    ...(touchedProtected.length > 0
      ? [`PROTECTED PATH WARNING: Request references protected path(s): ${touchedProtected.join(', ')}. Direct modification is blocked.`]
      : []),
  ];

  const testingStrategy = selectTestsForChanges(filesAffected, repo).map(
    (s) => `${s.name} (${s.category}${s.available ? '' : ', unavailable in current runtime'})`,
  );

  return {
    planId: `plan_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: new Date().toISOString(),
    objective,
    taskType,
    language,
    providerUsed,
    repositoryFingerprint: repo.fingerprint,
    repositoryAnalysis,
    filesAffected,
    dependencies: deps,
    steps,
    testingStrategy,
    securityConsiderations,
    riskClassification,
    estimatedComplexity,
    rollbackStrategy:
      'Every applied edit writes a timestamped backup under .ultron/dev-backups or the worker checkpoint; restore anytime via POST /v1/engineering/rollback.',
    requiresApproval: mutating || touchedProtected.length > 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Intelligent Debugging & Root-Cause Diagnosis
// ---------------------------------------------------------------------------

export async function diagnoseFailure(
  errorOutput: string,
  repo: RepositoryIntelligence,
  options?: { attempt?: number; maxAttempts?: number; useAi?: boolean },
): Promise<DebugDiagnosis> {
  const cleaned = redactSecrets(String(errorOutput || '').trim()).slice(0, 8000);
  const attempt = Math.max(1, options?.attempt ?? 1);
  const maxAttempts = Math.max(1, Math.min(5, options?.maxAttempts ?? 3));

  let targetFile: string | null = null;
  let line: number | null = null;
  let column: number | null = null;
  let errorCategory = 'runtime_error';
  let confidence: 'confirmed' | 'probable' = 'probable';
  let rootCause = 'Unclassified failure output; inspect full stack trace before editing.';
  let proposedFix = 'Isolate the failing line, write a minimal reproduction test, and apply a targeted additive patch.';

  // TypeScript diagnostic: path/to/file.ts(line,col): error TS####: message
  const tsMatch = /([A-Za-z0-9_./-]+\.(?:tsx?|jsx?|mts|cts))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/.exec(cleaned);
  // Python traceback: File "path/to/file.py", line N
  const pyMatch = /File "([^"]+\.py)", line (\d+)[\s\S]*?((?:Syntax|Type|Name|Import|ModuleNotFound|Attribute|Value|Key|Assertion|Runtime)Error:\s*[^\n]+)/.exec(cleaned);
  // Node/JS ESM missing export or stack frame
  const esmMatch = /SyntaxError:\s*The requested module '([^']+)' does not provide an export named '([^']+)'/.exec(cleaned);
  const stackMatch = /at\s+(?:[^\n(]+\()?(?:file:\/\/)?([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs)):(\d+):(\d+)/.exec(cleaned);
  // Rust / Go compiler
  const rustMatch = /-->\s*([A-Za-z0-9_./-]+\.rs):(\d+):(\d+)/.exec(cleaned);
  const goMatch = /([A-Za-z0-9_./-]+\.go):(\d+):(\d+):\s*([^\n]+)/.exec(cleaned);

  if (tsMatch) {
    targetFile = tsMatch[1].replace(/^\.\//, '');
    line = Number(tsMatch[2]);
    column = Number(tsMatch[3]);
    errorCategory = `typescript:${tsMatch[4]}`;
    rootCause = `Confirmed TypeScript compiler error ${tsMatch[4]} at ${targetFile}:${line}:${column}: ${tsMatch[5].trim()}`;
    proposedFix = `Open ${targetFile} around line ${line}, resolve the ${tsMatch[4]} type mismatch with a minimal additive edit, then re-run frontend_typecheck.`;
    confidence = 'confirmed';
  } else if (esmMatch) {
    errorCategory = 'module_export_mismatch';
    rootCause = `Confirmed ESM named export mismatch: module '${esmMatch[1]}' is missing export '${esmMatch[2]}'.`;
    proposedFix = `Export '${esmMatch[2]}' from '${esmMatch[1]}' (or update the importer to match the actual exported symbol) and verify server boot.`;
    confidence = 'confirmed';
    const fileHit = /([A-Za-z0-9_./-]+\.(?:ts|js|mjs)):(\d+)/.exec(cleaned);
    if (fileHit) {
      targetFile = fileHit[1].replace(repo.workspaceRoot, '').replace(/^\/+/, '');
      line = Number(fileHit[2]);
    }
  } else if (pyMatch) {
    targetFile = pyMatch[1].replace(repo.workspaceRoot, '').replace(/^\/+/, '');
    line = Number(pyMatch[2]);
    errorCategory = 'python_exception';
    rootCause = `Confirmed Python exception at ${targetFile}:${line}: ${pyMatch[3].trim()}`;
    proposedFix = `Inspect ${targetFile}:${line} and fix the exception cause with a minimal patch, then re-run the targeted pytest module.`;
    confidence = 'confirmed';
  } else if (rustMatch) {
    targetFile = rustMatch[1];
    line = Number(rustMatch[2]);
    column = Number(rustMatch[3]);
    errorCategory = 'rust_compiler_error';
    rootCause = `Confirmed Rust diagnostic at ${targetFile}:${line}:${column}.`;
    proposedFix = `Inspect ${targetFile}:${line} and resolve compiler error before re-running cargo test.`;
    confidence = 'confirmed';
  } else if (goMatch) {
    targetFile = goMatch[1];
    line = Number(goMatch[2]);
    column = Number(goMatch[3]);
    errorCategory = 'go_compiler_error';
    rootCause = `Confirmed Go diagnostic at ${targetFile}:${line}:${column}: ${goMatch[4].trim()}`;
    proposedFix = `Inspect ${targetFile}:${line} and fix the Go build error before re-running go test.`;
    confidence = 'confirmed';
  } else if (stackMatch) {
    targetFile = stackMatch[1].replace(repo.workspaceRoot, '').replace(/^\/+/, '');
    line = Number(stackMatch[2]);
    column = Number(stackMatch[3]);
    errorCategory = 'node_stack_trace';
    rootCause = `Probable failure origin at ${targetFile}:${line}:${column} based on stack trace frame.`;
    proposedFix = `Verify preconditions and error handling around ${targetFile}:${line} and add a targeted regression test.`;
    confidence = 'probable';
  }

  // Trace dependency chain from real repository graph
  const dependencyChain: string[] = [];
  if (targetFile) {
    const normalizedTarget = targetFile.replace(/\\/g, '/');
    const matchNode = repo.dependencyGraph.nodes.find(
      (n) => n.id === normalizedTarget || n.id.endsWith(normalizedTarget),
    );
    const key = matchNode?.id || normalizedTarget;
    dependencyChain.push(key);
    for (const e of repo.dependencyGraph.edges) {
      if (e.from === key && !dependencyChain.includes(e.to)) dependencyChain.push(e.to);
      if (e.to === key && !dependencyChain.includes(e.from)) dependencyChain.push(e.from);
      if (dependencyChain.length >= 8) break;
    }
  }

  let providerUsed = 'local-parser';
  if (options?.useAi !== false && cleaned.length > 0 && (isGeminiConfigured() || isNvidiaConfigured())) {
    const aiResp = await tryAiPlanEnrichment(
      `Given this error (${errorCategory}), suggest one concise minimal fix in 1-2 sentences without inventing file names:\n${cleaned.slice(0, 1200)}`,
    );
    if (aiResp) {
      proposedFix = `${proposedFix} AI note: ${aiResp.text}`;
      providerUsed = aiResp.provider;
    }
  }

  const allowRetry = attempt < maxAttempts;
  return {
    id: `dbg_${crypto.randomBytes(4).toString('hex')}`,
    analyzedAt: new Date().toISOString(),
    exactError: cleaned.slice(0, 2000),
    errorCategory,
    targetFile,
    line,
    column,
    dependencyChain,
    rootCause,
    confidence,
    proposedFix,
    verificationSteps: [
      'Apply minimal patch only after explicit user approval (backup saved automatically).',
      'Re-run the specific failing test or compiler check first.',
      'Re-run previously passing suites to verify zero regressions.',
    ],
    repairBudget: {
      attempt,
      maxAttempts,
      allowRetry,
      reason: allowRetry
        ? `Bounded repair attempt ${attempt} of ${maxAttempts} allowed.`
        : `Repair budget exhausted (${attempt}/${maxAttempts}). Stop automatic edits and escalate to operator.`,
    },
    providerUsed,
  };
}

// ---------------------------------------------------------------------------
// 4. Intelligent Test Strategy & Sandboxed Runner
// ---------------------------------------------------------------------------

export function selectTestsForChanges(
  changedFiles: string[],
  repo: RepositoryIntelligence,
): DetectedTestSuite[] {
  if (!changedFiles.length) return repo.testSuites;
  const lowerFiles = changedFiles.map((f) => f.toLowerCase());
  const wantsFrontend = lowerFiles.some((f) => f.startsWith('frontend/') || f.endsWith('.tsx') || f.endsWith('.jsx') || f.endsWith('.css'));
  const wantsBackend = lowerFiles.some((f) => f === 'server.ts' || f.startsWith('server/') || f.endsWith('.ts'));
  const wantsPython = lowerFiles.some((f) => f.endsWith('.py'));
  const wantsRust = lowerFiles.some((f) => f.endsWith('.rs') || f === 'cargo.toml');
  const wantsGo = lowerFiles.some((f) => f.endsWith('.go') || f === 'go.mod');
  const wantsJava = lowerFiles.some((f) => f.endsWith('.java') || f === 'pom.xml');
  const wantsCpp = lowerFiles.some((f) => f.endsWith('.c') || f.endsWith('.cpp') || f === 'cmakelists.txt');

  const selected = repo.testSuites.filter((suite) => {
    if (suite.category === 'security') return true;
    if (wantsFrontend && (suite.category === 'frontend' || suite.category === 'typecheck' || suite.category === 'build')) return true;
    if (wantsBackend && suite.category === 'backend') return true;
    if (wantsPython && suite.ecosystem === 'python') return true;
    if (wantsRust && suite.ecosystem === 'rust') return true;
    if (wantsGo && suite.ecosystem === 'go') return true;
    if (wantsJava && suite.ecosystem === 'java_spring') return true;
    if (wantsCpp && suite.ecosystem === 'c_cpp') return true;
    return false;
  });

  return selected.length > 0 ? selected : repo.testSuites;
}

function parseTestCounts(output: string, exitCode: number | null): { executed: number; passed: number; failed: number; skipped: number } {
  // node --test summary: "# tests N", "# pass N", "# fail N", "# skipped N"
  const nodeTests = /#\s*tests\s+(\d+)/i.exec(output);
  if (nodeTests) {
    const executed = Number(nodeTests[1]);
    const passed = Number(/#\s*pass\s+(\d+)/i.exec(output)?.[1] ?? 0);
    const failed = Number(/#\s*fail\s+(\d+)/i.exec(output)?.[1] ?? 0);
    const skipped = Number(/#\s*skipped\s+(\d+)/i.exec(output)?.[1] ?? 0);
    return { executed, passed, failed, skipped };
  }
  // vitest: "Tests  5 passed (5)" or "Tests  1 failed | 4 passed (5)"
  const vitestPassed = /(\d+)\s+passed/i.exec(output);
  const vitestFailed = /(\d+)\s+failed/i.exec(output);
  const vitestSkipped = /(\d+)\s+skipped/i.exec(output);
  if (vitestPassed || vitestFailed) {
    const passed = Number(vitestPassed?.[1] ?? 0);
    const failed = Number(vitestFailed?.[1] ?? 0);
    const skipped = Number(vitestSkipped?.[1] ?? 0);
    return { executed: passed + failed, passed, failed, skipped };
  }
  // Binary check (typecheck/build)
  if (exitCode === 0) return { executed: 1, passed: 1, failed: 0, skipped: 0 };
  if (exitCode !== null) return { executed: 1, passed: 0, failed: 1, skipped: 0 };
  return { executed: 0, passed: 0, failed: 0, skipped: 1 };
}

function runCommandSandboxed(
  workspaceRoot: string,
  command: string[],
  relCwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; output: string; timedOut: boolean; cancelled: boolean; durationMs: number }> {
  const cwd = path.resolve(workspaceRoot, relCwd || '.');
  const start = Date.now();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, output: 'Cancelled before start.', timedOut: false, cancelled: true, durationMs: 0 });
      return;
    }

    let child: ReturnType<typeof spawn> | null = null;
    let output = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        output: redactSecrets(output).slice(-MAX_OUTPUT_CHARS),
        timedOut,
        cancelled,
        durationMs: Date.now() - start,
      });
    };

    const onAbort = () => {
      cancelled = true;
      try {
        child?.kill('SIGTERM');
      } catch {
        // Ignore
      }
      finish(null);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill('SIGTERM');
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const bin = command[0].includes(path.sep) ? path.resolve(workspaceRoot, command[0]) : command[0];
      child = spawn(bin, command.slice(1), {
        cwd,
        env: buildSanitizedEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        if (output.length < MAX_OUTPUT_CHARS * 2) output += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (output.length < MAX_OUTPUT_CHARS * 2) output += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        output += `\nSpawn error: ${err.message}`;
        finish(127);
      });
      child.on('close', (code) => finish(code));
    } catch (err) {
      output += err instanceof Error ? err.message : 'Failed to start sandboxed command.';
      finish(127);
    }
  });
}

export async function runSelectedTests(params: {
  workspaceRoot: string;
  repo: RepositoryIntelligence;
  changedFiles?: string[];
  suiteIds?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  previousPassedIds?: string[];
}): Promise<TestRunSummary> {
  const timeoutMs = Math.max(2_000, Math.min(120_000, params.timeoutMs ?? 60_000));
  const changedFiles = params.changedFiles ?? [];
  const candidates =
    params.suiteIds && params.suiteIds.length > 0
      ? params.repo.testSuites.filter((s) => params.suiteIds!.includes(s.id))
      : selectTestsForChanges(changedFiles, params.repo);

  const results: SandboxTestResult[] = [];
  for (const suite of candidates) {
    if (params.signal?.aborted) {
      results.push({
        suiteId: suite.id,
        name: suite.name,
        category: suite.category,
        command: suite.command,
        cwd: suite.cwd,
        status: 'cancelled',
        exitCode: null,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 1,
        durationMs: 0,
        outputExcerpt: 'Cancelled by operator.',
      });
      continue;
    }

    if (!suite.available) {
      results.push({
        suiteId: suite.id,
        name: suite.name,
        category: suite.category,
        command: suite.command,
        cwd: suite.cwd,
        status: 'skipped',
        exitCode: null,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 1,
        durationMs: 0,
        outputExcerpt: '',
        skipReason: suite.reason || 'Runner unavailable in this environment.',
      });
      continue;
    }

    if (suite.command[0] === 'internal:security_scan') {
      const scanStart = Date.now();
      const report = scanWorkspaceSecurity(params.workspaceRoot);
      const blocking = report.summary.critical + report.summary.blocked;
      results.push({
        suiteId: suite.id,
        name: suite.name,
        category: 'security',
        command: suite.command,
        cwd: '.',
        status: blocking > 0 ? 'failed' : 'passed',
        exitCode: blocking > 0 ? 1 : 0,
        executed: Math.max(1, report.filesScanned),
        passed: blocking > 0 ? 0 : 1,
        failed: blocking > 0 ? blocking : 0,
        skipped: 0,
        durationMs: Date.now() - scanStart,
        outputExcerpt: `Scanned ${report.filesScanned} file(s): critical=${report.summary.critical}, high=${report.summary.high}, medium=${report.summary.medium}, low=${report.summary.low}, blocked=${report.summary.blocked}`,
      });
      continue;
    }

    const run = await runCommandSandboxed(params.workspaceRoot, suite.command, suite.cwd, timeoutMs, params.signal);
    const counts = parseTestCounts(run.output, run.exitCode);
    const status: SandboxTestResult['status'] = run.cancelled
      ? 'cancelled'
      : run.timedOut
        ? 'timed_out'
        : run.exitCode === 0
          ? 'passed'
          : 'failed';
    results.push({
      suiteId: suite.id,
      name: suite.name,
      category: suite.category,
      command: suite.command,
      cwd: suite.cwd,
      status,
      exitCode: run.exitCode,
      ...counts,
      durationMs: run.durationMs,
      outputExcerpt: run.output.slice(-2400),
    });
  }

  const totals = results.reduce(
    (acc, r) => ({
      executed: acc.executed + r.executed,
      passed: acc.passed + r.passed,
      failed: acc.failed + r.failed,
      skipped: acc.skipped + r.skipped,
    }),
    { executed: 0, passed: 0, failed: 0, skipped: 0 },
  );

  const buildRes = results.find((r) => r.category === 'build');
  const buildStatus: TestRunSummary['buildStatus'] = !buildRes
    ? 'not_run'
    : buildRes.status === 'passed'
      ? 'passed'
      : 'failed';

  const prevPassed = new Set(params.previousPassedIds ?? []);
  const regressed = results.some((r) => prevPassed.has(r.suiteId) && r.status === 'failed');
  const regressionStatus: TestRunSummary['regressionStatus'] =
    prevPassed.size === 0 ? 'unknown' : regressed ? 'regression_detected' : 'clean';

  const remainingRisks: string[] = [];
  for (const r of results) {
    if (r.status === 'failed') remainingRisks.push(`${r.name} failed (exit ${r.exitCode}).`);
    if (r.status === 'timed_out') remainingRisks.push(`${r.name} timed out after ${timeoutMs}ms.`);
    if (r.status === 'skipped') remainingRisks.push(`${r.name} skipped: ${r.skipReason || 'runner unavailable'}.`);
  }

  return {
    runId: `trun_${crypto.randomBytes(4).toString('hex')}`,
    executedAt: new Date().toISOString(),
    changedFiles,
    selectedSuites: candidates.map((c) => c.id),
    results,
    totals,
    buildStatus,
    regressionStatus,
    remainingRisks,
    sandboxPolicy: {
      shellFalse: true,
      secretsStripped: true,
      workspaceConfined: true,
      timeoutMs,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Security & Protected-Path Static Scanner
// ---------------------------------------------------------------------------

const SECURITY_PATTERNS: Array<{
  category: string;
  severity: AeiSecurityFinding['severity'];
  regex: RegExp;
  message: string;
  recommendation: string;
  blocked: boolean;
}> = [
  {
    category: 'hardcoded_secret',
    severity: 'critical',
    regex: /\b(?:AIza[0-9A-Za-z_-]{32,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{25,}|nvapi-[A-Za-z0-9_-]{20,})\b/,
    message: 'Potential hardcoded API key or access token detected.',
    recommendation: 'Move credentials to server-side environment variables and keep placeholders empty in .env.example.',
    blocked: true,
  },
  {
    category: 'shell_execution',
    severity: 'high',
    regex: /\bshell\s*:\s*true\b|\bshell\s*=\s*True\b/,
    message: 'Shell command execution enabled (shell=true).',
    recommendation: 'Use explicit argv arrays with shell=false.',
    blocked: false,
  },
  {
    category: 'raw_html_sink',
    severity: 'medium',
    regex: /\b(?:dangerouslySetInnerHTML|innerHTML\s*=|outerHTML\s*=|document\.write\()/,
    message: 'Potential unsafe HTML sink detected.',
    recommendation: 'Use safe framework text bindings or sanitize untrusted HTML strictly.',
    blocked: false,
  },
  {
    category: 'insecure_eval',
    severity: 'high',
    regex: /\b(?:eval|new\s+Function)\s*\(/,
    message: 'Dynamic code evaluation detected.',
    recommendation: 'Replace dynamic eval/Function with structured parsing or explicit handlers.',
    blocked: false,
  },
];

export function scanContentForSecurity(
  items: Array<{ path: string; content: string }>,
  scope: 'workspace' | 'patch',
): AeiSecurityScanReport {
  const findings: AeiSecurityFinding[] = [];
  const protectedPathsBlocked: string[] = [];

  for (const item of items) {
    if (scope === 'patch' && isProtectedPath(item.path)) {
      protectedPathsBlocked.push(item.path);
      findings.push({
        id: `sec_${crypto.randomBytes(3).toString('hex')}`,
        severity: 'critical',
        category: 'protected_path',
        file: item.path,
        line: null,
        message: `Edit targets protected path "${item.path}".`,
        recommendation: 'Keep protected host/backend paths untouched; apply additive changes outside protected paths.',
        blocked: true,
      });
    }

    const lines = item.content.split(/\r?\n/);
    for (let i = 0; i < lines.length && findings.length < 100; i++) {
      const line = lines[i];
      // Skip regex pattern definitions inside scanner files themselves
      if (item.path.endsWith('aeiEngine.ts') || item.path.endsWith('security_agent.py') || item.path.endsWith('.test.ts')) {
        continue;
      }
      for (const pat of SECURITY_PATTERNS) {
        if (pat.regex.test(line)) {
          findings.push({
            id: `sec_${crypto.randomBytes(3).toString('hex')}`,
            severity: pat.severity,
            category: pat.category,
            file: item.path,
            line: i + 1,
            message: redactSecrets(pat.message),
            recommendation: pat.recommendation,
            blocked: pat.blocked,
          });
        }
      }
    }
  }

  const summary = {
    critical: findings.filter((f) => f.severity === 'critical').length,
    high: findings.filter((f) => f.severity === 'high').length,
    medium: findings.filter((f) => f.severity === 'medium').length,
    low: findings.filter((f) => f.severity === 'low').length,
    blocked: findings.filter((f) => f.blocked).length,
  };

  return {
    scannedAt: new Date().toISOString(),
    scope,
    filesScanned: items.length,
    findings,
    summary,
    protectedPathsBlocked,
  };
}

export function scanWorkspaceSecurity(workspaceRoot: string): AeiSecurityScanReport {
  const { files } = walkWorkspaceFiles(workspaceRoot);
  const items: Array<{ path: string; content: string }> = [];
  for (const rel of files) {
    if (!/\.(?:ts|tsx|js|jsx|py|go|rs|java|c|cpp|sh)$/i.test(rel)) continue;
    const content = safeReadUtf8(workspaceRoot, rel);
    if (content) items.push({ path: rel, content });
    if (items.length >= 200) break;
  }
  return scanContentForSecurity(items, 'workspace');
}

export async function inspectGitDiff(workspaceRoot: string): Promise<{
  isGitRepo: boolean;
  diff: string;
  note?: string;
}> {
  const root = path.resolve(workspaceRoot);
  if (!fs.existsSync(path.join(root, '.git'))) {
    return {
      isGitRepo: false,
      diff: '',
      note: 'Workspace is not initialized as a Git repository.',
    };
  }
  const run = await runCommandSandboxed(root, ['git', 'diff', '--stat', '--patch'], '.', 8_000);
  return {
    isGitRepo: true,
    diff: redactSecrets(run.output),
    note: run.exitCode === 0 ? undefined : `git diff exited with ${run.exitCode}`,
  };
}

export function getProviderHealthSummary() {
  const nv = getNvidiaStatus();
  return {
    geminiConfigured: isGeminiConfigured(),
    nvidiaConfigured: nv.configured,
    nvidiaSlot: nv.activeKeySlot,
    failoverOrder: ['gemini', 'nvidia', 'local-deterministic'],
  };
}
