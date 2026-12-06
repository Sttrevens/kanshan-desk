import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ManagedProviderId } from "../../../shared/src/index.ts";
import type { ProviderDescriptor } from "./types.ts";

const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  path.join(os.homedir(), ".npm-global", "bin"),
];

export function resolveExecutable(bin: string): string | undefined {
  const pathEnv = process.env.PATH || "";
  const dirs = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    ...EXTRA_BIN_DIRS,
  ];
  const seen = new Set<string>();
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];

  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of exts) {
      const full = path.join(dir, `${bin}${ext}`);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

interface ProviderSpec {
  id: ManagedProviderId;
  label: string;
  shortLabel: string;
  binary: string;
  supportsApprovals: boolean;
  supportsResume: boolean;
  supportsDiff: boolean;
}

const PROVIDER_SPECS: ProviderSpec[] = [
  {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    binary: "codex",
    supportsApprovals: true,
    supportsResume: true,
    supportsDiff: true,
  },
  {
    id: "pi-durable",
    label: "Pi Agent",
    shortLabel: "Pi",
    binary: "pi",
    supportsApprovals: true,
    supportsResume: true,
    supportsDiff: true,
  },
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "CC",
    binary: "claude",
    supportsApprovals: true,
    supportsResume: true,
    supportsDiff: true,
  },
  {
    id: "antigravity",
    label: "Antigravity CLI",
    shortLabel: "AGY",
    binary: "agy",
    supportsApprovals: true,
    supportsResume: true,
    supportsDiff: true,
  },
];

let cachedAt = 0;
let cachedList: ProviderDescriptor[] | null = null;

export function clearProviderProbeCache(): void {
  cachedAt = 0;
  cachedList = null;
}

export function probeManagedProviders(force = false): ProviderDescriptor[] {
  const now = Date.now();
  if (!force && cachedList && now - cachedAt < 15_000) {
    return cachedList;
  }
  cachedList = PROVIDER_SPECS.map((spec) => {
    const binaryPath = resolveExecutable(spec.binary);
    return {
      ...spec,
      available: Boolean(binaryPath),
      binaryPath,
      reasonUnavailable: binaryPath ? undefined : `本机未检测到 ${spec.binary} 命令`,
    };
  });
  cachedAt = now;
  return cachedList;
}

export function isProviderAvailable(id: ManagedProviderId): boolean {
  return probeManagedProviders().some((p) => p.id === id && p.available);
}

export function getProviderDescriptor(id: ManagedProviderId): ProviderDescriptor | undefined {
  return probeManagedProviders().find((p) => p.id === id);
}
