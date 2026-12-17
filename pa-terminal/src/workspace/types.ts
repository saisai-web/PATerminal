// ============================================================
// 型
// ============================================================

import type { Pane } from "../terminal/pane";
import type { TreeNode } from "../terminal/tree";
import type { WorkspaceView } from "./view";

/** ペインで検知した実行中の AI エージェント（claude / codex）。
    保存しておき、復元時に会話を引き継ぐ再開コマンドを組み立てる
    （`src/features/agents/agents.ts` の resumeCommandFor）。 */
export type PaneAgentInfo = {
  kind: string;
  /** エージェント CLI の保存ファイルから解決した会話 ID。無ければ
      `--continue` / `resume --last` 相当の「最後の会話」再開に退化する */
  sessionId?: string;
  /** フォルダ移動後の再開では、CLI に保存された旧 cwd よりペインの cwd を優先する。 */
  useCurrentCwd?: boolean;
};

/** セッションで行われた AI エージェント会話の索引（入力履歴ダイアログ用）。
    本文は持たず、CLI の保存ファイルを会話 ID で引く（workspace/agent-history.ts）。 */
export type AgentConversationRef = {
  kind: string;
  sessionId: string;
  /** このセッションで最初に観測した時刻（ms） */
  seenAt: number;
};

export type PaneSpec = {
  title?: string;
  shell?: string;
  args?: string[];
  /** 直接起動したプロセスを復元するときだけ使う実行ファイルと引数。 */
  resumeShell?: string;
  resumeArgs?: string[];
  cwd?: string;
  /** 初回起動時に流し込むコマンド。末尾の改行は自動付与。 */
  run?: string;
  /** セッション復元時に run の代わりに流し込むコマンド。例: "claude --continue" */
  resumeRun?: string;
  /** 実行中に検知した AI エージェント。復元時の自動再開に使う（検知は features/agents） */
  agent?: PaneAgentInfo;
  /** チャットモード（features/chat）。TUI と並ぶ会話型 UI の表示状態と履歴 */
  chat?: PaneChatState;
};

export type PaneViewMode = "tui" | "chat" | "split" | "diff";

export type ChatEntry = {
  role: "user" | "assistant" | "tool" | "error" | "meta";
  text: string;
  /** role=tool のときのツール名 */
  tool?: string;
};

export type PaneChatState = {
  mode: PaneViewMode;
  /** claude の会話 ID。TUI の claude --resume と共有できる */
  sessionId?: string;
  entries?: ChatEntry[];
};

export type Rect = { x: number; y: number; w: number; h: number };

export type SerializedNode =
  | ({ kind: "leaf" } & PaneSpec & { scrollback?: string })
  | { kind: "split"; dir: "row" | "col"; ratio: number; a: SerializedNode; b: SerializedNode };

export type ShellKind = "default" | "powershell" | "cmd";
export type ActivityState = "running" | "waiting" | "done";

/** セッション項目に付けられるテーマ対応の背景色。保存値にもこのIDだけを使う。 */
export const WORKSPACE_BACKGROUND_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
] as const;
export type WorkspaceBackgroundColor = (typeof WORKSPACE_BACKGROUND_COLORS)[number];

/** session.json の手編集や将来の値を安全に無色へ退避する。 */
export function normalizeWorkspaceBackgroundColor(
  value: unknown,
): WorkspaceBackgroundColor | undefined {
  return WORKSPACE_BACKGROUND_COLORS.includes(value as WorkspaceBackgroundColor)
    ? (value as WorkspaceBackgroundColor)
    : undefined;
}

export type WorkspaceGroup = {
  id: string;
  name: string;
  /** 未指定ならトップレベル。グループはセッションと独立して空でも保持する */
  parentId?: string;
  /** 同じ親階層でのサイドバー表示順。未指定の旧データは従来順へフォールバックする */
  sidebarOrder?: number;
  /** 見出しと配下の行に付けるテーマ対応の色。セッション背景色と同じIDを使う。
      null はユーザーが「色なし」を選んだ状態。undefined は自動色で、サイドバーの並びで赤と青を交互に付ける */
  color?: WorkspaceBackgroundColor | null;
};

export type Workspace = {
  id: string;
  name: string;
  /** サイドバーと先頭ペインのバーに表示するセッション固有のメモ */
  note?: string;
  /** メモを一度でも書き換えた（自動入力を含む）。空でも入力履歴から自動入力しない */
  noteTouched?: boolean;
  /** サイドバーの同じ階層内で先頭に固定する */
  pinned?: boolean;
  /** 通常の一覧から退避し、アーカイブフィルターだけに表示する */
  archived?: boolean;
  /** 最後にアクティブ化した時刻（ms）。「最近操作した順」の並べ替えに使う */
  lastOpAt?: number;
  /** 最後にターミナルへ打鍵した時刻（ms、分単位の粗さ）。「直近使用」バッジに使う */
  lastInputAt?: number;
  /** サイドバー項目のテーマ対応背景色 */
  backgroundColor?: WorkspaceBackgroundColor;
  /** このセッションで行われた claude / codex の会話（古い順） */
  agentHistory?: AgentConversationRef[];
  /** 表示上の束ねのみ。WorkspaceGroup.id を保持する */
  group?: string;
  /** 同じ親階層でのサイドバー表示順。未指定の旧データは従来順へフォールバックする */
  sidebarOrder?: number;
  shellKind: ShellKind;
  broadcast: boolean;
  /** 一斉入力の追加送信先セッション ID（自分自身は含めない）。空なら従来どおり
      このセッション内で閉じる。**ランタイム専用で session.json には保存しない**
      （起動直後は必ず空 = セッション内のみ）。一斉入力を切ると同時に空にする */
  broadcastTargets: Set<string>;
  root: TreeNode | null;
  /** このセッション専用の絶対配置レイヤー。#grid の子。複数セッションの同時表示も可能 */
  layer: HTMLDivElement;
  panes: Map<string, Pane>;
  /** 常設表示する直近の状態。未読を消してもクリアせず、保存はしない */
  activity: "done";
  /** 未読の完了通知。アクティブ化・アプリ復帰でクリア。保存しない */
  attention: "done" | "waiting" | null;
};

/** session.json に保存する1セッション分のデータ。実行中の Pane は含めず、
    復元に必要な構成・起動情報・スクロールバックだけを持つ。 */
export type SerializedWorkspace = {
  id: string;
  name: string;
  note?: string;
  noteTouched?: boolean;
  pinned?: boolean;
  /** 通常の一覧から退避し、アーカイブフィルターだけに表示する */
  archived?: boolean;
  /** 最後にアクティブ化した時刻（ms）。再起動後も「最近操作した順」を保つ */
  lastOpAt?: number;
  /** 最後にターミナルへ打鍵した時刻（ms）。再起動後も「直近使用」バッジを保つ */
  lastInputAt?: number;
  backgroundColor?: WorkspaceBackgroundColor;
  agentHistory?: AgentConversationRef[];
  /** WorkspaceGroup.id。復元時にグループが無ければトップレベルへ退避する */
  group?: string;
  /** 同じ親階層でのサイドバー表示順 */
  sidebarOrder?: number;
  shellKind: ShellKind;
  broadcast: boolean;
  root: SerializedNode;
};

/** 最近削除したセッション。originalIndex は元の表示位置へ戻すためのヒント。 */
export type DeletedWorkspace = SerializedWorkspace & {
  deletedAt: number;
  originalIndex?: number;
};

export type SessionV1 = { version: 1; broadcast: boolean; root: SerializedNode };

/** v3 までのグループは名前を Workspace.group に直接保存していた */
export type SessionV3 = {
  version: number;
  activeId: string;
  collapsedGroups?: string[];
  explorer?: { open?: boolean; showHidden?: boolean; favorites?: string[] };
  /** アプリ設定。optional なので旧ファイルもそのまま読める */
  settings?: {
    theme?: string;
    /** 対応言語コード（BCP47）。未知の値は boot() で既定言語に落とす */
    language?: string;
    notifications?: boolean;
    /** v3 までは文字列配列（全部が汎用）。リポジトリ専用は { text, repo } で持つ */
    quickPhrases?: Array<string | { text?: string; repo?: string }>;
    /** 新規セッションの場所フライアウトに出す「最近使った場所」（新しい順） */
    recentDirs?: string[];
    /** ターミナル上部の帯をたたんだ状態。開くまで開かないよう保存する */
    /** changes は廃止した変更ストリップの開閉（旧データに残るだけで読まない） */
    collapsed?: { changes?: boolean; quickPhrases?: boolean; oneLine?: true };
    /** worktree の作成先と Issue 実行で最後に選んだベースブランチを覚えておく */
    worktree?: {
      location?: "inside" | "outside";
      insideDir?: string;
      outsideDir?: string;
      /** 作成元の gitignore 対象を新しい worktree へコピーするか（既定 true） */
      inherit?: boolean;
      autoBranchName?: boolean;
    };
    /** ペアモードの実装役・レビュー役の既定起動コマンド（設定パネルで変更・入れ替え可能） */
    pair?: { implCmd?: string; reviewCmd?: string };
    /** 初回チュートリアル。"pending" は初回インストール、"update" は v1.0.0 より前からの更新で、
        どちらも完了・スキップで "done"。未設定は v1.0.0 より前の保存データ（= "update" 扱い） */
    tutorial?: "pending" | "update" | "done";
    /** 上部バーの「ツアー」で見終えた編（一覧の ✓ 表示用） */
    tours?: string[];
    /** 新しいグループへ自動で付ける色。未設定は赤青化より前の保存データで、
        6色の自動色を一度だけ赤か青へ振り直してから "red-blue" として保存する */
    groupColors?: "red-blue" | "none";
    /** true なら自動色は保存せず並びから交互に決める。未設定はランダムな赤青か6色を
        color に保存していた頃のデータで、それらを一度だけ自動色へ戻す */
    groupColorsAlternate?: boolean;
  };
  workspaces: Array<{
    id: string;
    name: string;
    note?: string;
    group?: string;
    shellKind: ShellKind;
    broadcast: boolean;
    root: SerializedNode;
  }>;
};

/** v4 = グループを独立エンティティ化し、空グループと親子階層に対応 */
export type SessionV4 = Omit<SessionV3, "workspaces"> & {
  groups: WorkspaceGroup[];
  workspaces: SerializedWorkspace[];
};

/** v5 = 最近削除したセッションを永続化し、再起動後も履歴ごと復元できる */
export type SessionV5 = Omit<SessionV4, "version"> & {
  version: 5;
  view?: WorkspaceView;
  deletedWorkspaces: DeletedWorkspace[];
};

/** changedMs = 最後に追加 / 変更された時刻（エポックからのミリ秒。取れなければ 0） */
export type FsEntry = { name: string; isDir: boolean; changedMs: number };
export type FsListing = { entries: FsEntry[]; truncated: boolean };
/** 配下検索のヒット1件。depth は検索起点からの階層（1 = 直下） */
export type FsMatch = { path: string; name: string; isDir: boolean; parent: string; depth: number };
export type FsSearchResult = { matches: FsMatch[]; truncated: boolean };
