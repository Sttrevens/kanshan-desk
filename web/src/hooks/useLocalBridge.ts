import { useEffect, useState } from "react";

export const LOCAL_BRIDGE_URL = "http://127.0.0.1:47891";

export interface LocalBridgeTarget {
  sessionId: string;
  canOpenSessionUrl?: boolean;
  sessionUrlLabel?: string;
  canFocusApp?: boolean;
  canOpenFolder?: boolean;
  canResumeTerminal?: boolean;
  appLabel?: string;
  editorLabel?: string;
  hasResumeCmd?: boolean;
}

export interface LocalBridgeState {
  localOnline: boolean;
  localTargets: Record<string, LocalBridgeTarget>;
  markOffline: () => void;
}

export function useLocalBridge(): LocalBridgeState {
  const [localOnline, setLocalOnline] = useState(false);
  const [localTargets, setLocalTargets] = useState<Record<string, LocalBridgeTarget>>({});

  useEffect(() => {
    let active = true;
    const probe = async () => {
      try {
        const controller = new AbortController();
        // 4s timeout: ECONNREFUSED returns in <5ms when offline, while allowing Chrome's Local Network Access prompt time to resolve.
        const t = window.setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(`${LOCAL_BRIDGE_URL}/health`, { signal: controller.signal });
        window.clearTimeout(t);
        if (!resp.ok || !active) {
          if (active) setLocalOnline(false);
          return;
        }
        const data = (await resp.json()) as { ok?: boolean; targets?: LocalBridgeTarget[] };
        if (data.ok && active) {
          setLocalOnline(true);
          const map: Record<string, LocalBridgeTarget> = {};
          for (const item of data.targets ?? []) map[item.sessionId] = item;
          setLocalTargets(map);
        } else if (active) {
          setLocalOnline(false);
        }
      } catch {
        if (active) setLocalOnline(false);
      }
    };
    probe();
    const iv = window.setInterval(probe, 5000);
    return () => {
      active = false;
      window.clearInterval(iv);
    };
  }, []);

  return {
    localOnline,
    localTargets,
    markOffline: () => setLocalOnline(false),
  };
}
