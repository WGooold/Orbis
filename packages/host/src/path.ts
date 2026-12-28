/** 固定选路：已握手的 LAN 优先，Relay 兜底；RTT 仅供展示（ADR-0050）。 */
import type { PathKind } from "@orbis/protocol";

/** 生效路径的中文说法，给日志与界面用（§14 B4 显示的就是这两个词）。 */
export const PATH_LABELS: Record<PathKind, string> = {
  lan: "LAN 直连",
  p2p: "P2P 直连",
  relay: "中继",
};

export function describePath(kind: PathKind | undefined): string {
  return kind === undefined ? "无可用路径" : PATH_LABELS[kind];
}

/**
 * 选路结果。
 *
 * 用结构而不是 `PathKind | undefined`，是因为「没变」和「变成没有路径可用」是两件事：
 * 前者无需动作，后者意味着任何出站推送都得先攒着。把它俩都压成 `undefined` 会让
 * 调用方无法区分——而这个区分恰好是「全部路径断掉」时的正确行为所在。
 */
export type PathChange =
  | { changed: false }
  | { changed: true; from: PathKind | undefined; to: PathKind | undefined };

const UNCHANGED: PathChange = { changed: false };

export class PathSelector {
  readonly #available = new Set<PathKind>();
  readonly #suspect = new Set<PathKind>();
  readonly #rtt = new Map<PathKind, number>();
  #active: PathKind | undefined;

  get active(): PathKind | undefined {
    return this.#active;
  }

  get activeRttMs(): number | undefined {
    return this.#active === undefined ? undefined : this.#rtt.get(this.#active);
  }

  get available(): readonly PathKind[] {
    return this.#ordered();
  }

  isSuspect(kind: PathKind): boolean {
    return this.#suspect.has(kind);
  }

  rttOf(kind: PathKind): number | undefined {
    return this.#rtt.get(kind);
  }

  markAvailable(kind: PathKind): PathChange {
    this.#available.add(kind);
    this.#suspect.delete(kind);
    const best = this.#best();
    if (best === this.#active) return UNCHANGED;
    return this.#activate(best);
  }

  /**
   * ADR-0146 §2：高优路径长期无入站而低优路径已证实新鲜可达时，将高优路径置为怀疑态（suspect），
   * 让已验证新鲜的可用路径当拍接管出站；若当前没有任何非怀疑态备选路径，则保留自身作为兜底，不制造空窗。
   */
  markSuspect(kind: PathKind): PathChange {
    if (!this.#available.has(kind) || this.#suspect.has(kind)) return UNCHANGED;
    this.#suspect.add(kind);
    const best = this.#best();
    if (best === this.#active) return UNCHANGED;
    return this.#activate(best);
  }

  /** 怀疑态路径收到合法入站帧（或探针回声），立即恢复其正常优先级选路资格。 */
  clearSuspect(kind: PathKind): PathChange {
    if (!this.#suspect.delete(kind)) return UNCHANGED;
    const best = this.#best();
    if (best === this.#active) return UNCHANGED;
    return this.#activate(best);
  }

  /**
   * 一条路径消失（socket 关闭 / 对端不可达）。
   * 当前路径消失了就立刻换，不等采样——等三拍才回落中继正是要避免的行为。
   */
  markUnavailable(kind: PathKind): PathChange {
    this.#available.delete(kind);
    this.#suspect.delete(kind);
    this.#rtt.delete(kind);
    if (this.#active !== kind) return UNCHANGED;
    return this.#activate(this.#best());
  }

  /**
   * 记一次 RTT 采样。只服务于展示（生效路径的 `rttMs`），不触发换路——
   * 换路由优先级决定，见类注释。
   */
  observeRtt(kind: PathKind, rttMs: number): PathChange {
    if (!this.#available.has(kind)) return UNCHANGED;
    this.#rtt.set(kind, rttMs);
    return UNCHANGED;
  }

  #ordered(): PathKind[] {
    return (["lan", "p2p", "relay"] as const).filter((kind) => this.#available.has(kind));
  }

  #orderedFresh(): PathKind[] {
    return (["lan", "p2p", "relay"] as const).filter(
      (kind) => this.#available.has(kind) && !this.#suspect.has(kind),
    );
  }

  #best(): PathKind | undefined {
    // ADR-0146 §2：优先在已验证新鲜的路径中按 lan > p2p > relay 选择；若全部处于怀疑探测中则保留最高档兜底。
    return this.#orderedFresh()[0] ?? this.#ordered()[0];
  }

  #activate(kind: PathKind | undefined): PathChange {
    const from = this.#active;
    this.#active = kind;
    return from === kind ? UNCHANGED : { changed: true, from, to: kind };
  }
}
