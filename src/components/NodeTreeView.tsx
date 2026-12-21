/**
 * NodeTreeView - 节点树视图（T3 R2.2/R2.2bis/R2.5-AC4 P0 核心）
 *
 * 数据源 GET /api/mapping/tree（P2-T7 已有），按 parent_node_token
 * 在前端重建树。
 *
 * 决策5（同级拖拽）：HTML5 DnD。松开后向 POST /api/mapping/reorder
 * 发送该父节点下完整新顺序；跨父拖拽拒绝 + Toast 提示。
 *
 * 决策1：业务标记 [T][D][R] 作为独立小标签展示（不嵌入标题）。
 *
 * 搜索：标题模糊匹配；命中节点高亮 + 自动展开父级路径。
 * 过滤：全部 / 仅变更 / 仅错误 / 仅孤儿（孤儿基于 _index.json.orphan_files，
 *       由父组件通过 orphanPaths prop 注入；详见 P1-1 修复说明）。
 *
 * 视图与分组：
 *   - 飞书结构视图：按 watchedRoot 分组顶层节点（filter wiki_node_token != null）。
 *     由父组件通过 `watchedRoots` + `nodes` 注入。
 *   - 自定义归档：底部渲染快捷添加的零散云文档分组。
 *   - 底部紧凑单行：统计与同级拖拽/键盘导航说明 Tooltip，空间利用最大化。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search, Filter, RefreshCw, AlertTriangle, Cloud, ChevronRight, Plus, FolderArchive, Folder, FileText, Table, FileType, Trash2, HelpCircle } from 'lucide-react';
import { Card, CardBody } from './common/Card';
import { TreeNode } from './TreeNode';
import { EmptyState } from './common/EmptyState';
import { useToast } from './common/Toast';
import { appLogger } from '../utils/appLogger';
import { TreeSelectionBox } from './TreeSelectionBox';
import { applySelectionGesture, createSelectionResolver, type SelectionModifiers } from '../utils/treeSelection';
import { SourceNodeMenu, type SourceMenuTarget } from './SourceNodeMenu';
import { insertionSide, reorderSiblings, siblingDropTarget } from '../utils/treeReorder';
import { getMappingTree, reorderMapping } from '../api/client';
import { cloudMoveFace } from './move-out/labels';
import { normalizeExternalUrl } from '../utils/external-url';
import { displayNodeKey, recoverDisplayHierarchy } from '../utils/displayHierarchy';
import type { CloudMoveRecord, CustomFolder, MappingNode, TreeNavTarget, WatchedRoot } from '../types';

type TreeFilter = 'all' | 'changed' | 'error' | 'orphan';

/** 未分类分组的折叠 key（不与任何 watchedRoot.url 冲突）。 */
const UNCLASSIFIED_KEY = '__unclassified__';
const CUSTOM_ARCHIVE_KEY = '__custom_archive__';

const FILTER_LABEL: Record<TreeFilter, string> = {
  all: '全部',
  changed: '仅变更',
  error: '仅错误',
  orphan: '仅孤儿',
};

interface NodeTreeViewProps {
  /** Optional parent-supplied nodes (else fetch on mount). */
  nodes?: MappingNode[];
  selectedToken: string | null;
  onSelect: (objToken: string) => void;
  onSyncNode?: (objToken: string) => void;
  onOpenFolder?: (localPath: string) => void;
  onCopyLocalPath?: (localPath: string) => void;
  onRefreshed?: () => void;
  /** 文档右键与归档删除入口，由父层显示本地文件/屏蔽选项并刷新树。 */
  onDeleteDoc?: (doc: { objToken: string; title: string }) => void;
  onBatchAction?: (tokens: string[], action: 'delete' | 'block') => void;
  /**
   * P2-S7：「移出到云空间」右键入口（仅 watchedRoot 成员叶子显示，本地
   * 判断 + 服务端八分支门控兜底）。两段确认弹窗由父层（Dashboard）挂载。
   */
  /**
   * P2-S7：objToken → 最新移出记录（展示层 join，U48）：moved 覆盖
   * 「已删除」为「已移出」；moving/pending 显示「移出中」。
   */
  latestMoveByToken?: Map<string, CloudMoveRecord>;
  selectionVersion?: number;
  /** Business marks keyed by obj_token (e.g. parsed from title or rules). */
  businessMarksByToken?: Record<string, string[]>;
  /**
   * P1-1 fix (谛听): set of local_path strings that are orphans per
   * `_index.json.orphan_files`. The "仅孤儿" filter now matches this set
   * instead of the unreliable `local_path.includes('orphan')` heuristic
   * (MappingNode has no orphan marker field, and `/api/mapping/tree`
   * excludes true orphans because they have no obj_token).
   *
   * When empty, the "仅孤儿" filter renders an empty list (which is
   * accurate: no orphans found). The OrphanFileAlert (T11) is the
   * dedicated UI surface for surfacing orphan_files.
   */
  orphanPaths?: Set<string>;
  /** ClassName override for embedding in narrow layouts. */
  className?: string;
  /**
   * v0.2.0 structure-align Phase D (D1): watchedRoots for top-level
   * grouping. When provided, roots without parent_node_token are grouped
   * under their watchedRoot's display_name; when absent, the legacy flat
   * root list is used.
   */
  watchedRoots?: WatchedRoot[];
  /**
   * 自定义归档文件夹（数据源 GET /api/custom-folders，由父组件注入）。
   * 渲染在「自定义归档」区块：每个文件夹可收起/展开
   * （复用 watchedRoot 分组折叠交互），其下渲染文档行，点击 onSelect(objToken)
   * 联动详情卡。
   */
  customFolders?: CustomFolder[];
  /** 提供时在搜索行旁渲染「快捷添加云文档」+ 按钮（由父组件打开对话框）。 */
  onQuickAdd?: () => void;
  /**
   * 外部跳转导航请求（快捷添加/设置管理的「跳转查看」）。以 nonce 变化为
   * 触发信号；激活目标分组/自定义归档、展开并滚动定位，custom-doc 还会
   * 联动 onSelect 选中该文档。
   */
  focusRequest?: (TreeNavTarget & { nonce: number }) | null;
}

export interface TreeBucket {
  // parent_node_token (wiki_node_token form) → children sorted by sortOrder/title.
  // 飞书节点的 parent_node_token 指向父节点的 wiki_node_token（非 obj_token），
  // 因此 childrenByParent 的 key 必须按 parent_node_token 聚合，renderNode
  // 查子节点时也必须用 wiki_node_token 查（而非 obj_token）。
  childrenByParent: Map<string | null, MappingNode[]>;
  // obj_token → node (lookup)。供 DnD / expanded / selectedToken 等
  // 以 obj_token 为标识的查找使用（这些场景不依赖父子关系）。
  nodeByToken: Map<string, MappingNode>;
  // wiki_node_token → node (lookup)。飞书父子链专用索引：
  // parent_node_token 指向的就是父节点的 wiki_node_token。
  // 本地节点（wiki_node_token=null）不入此索引，其父子关系
  // 在飞书视图中无意义（飞书视图 server 已 filter wiki_node_token IS NOT NULL）。
  nodeByWikiToken: Map<string, MappingNode>;
}

function compareTreeNodes(a: MappingNode, b: MappingNode): number {
  const sa = a.sortOrder;
  const sb = b.sortOrder;
  if (sa != null && sb != null) return sa - sb;
  if (sa != null) return -1;
  if (sb != null) return 1;
  // Fallback: obj_edit_time desc as approximation of Feishu order.
  const ta = a.obj_edit_time ?? 0;
  const tb = b.obj_edit_time ?? 0;
  if (ta !== tb) return tb - ta;
  return a.title.localeCompare(b.title, 'zh-CN');
}

function buildTree(nodes: MappingNode[]): TreeBucket {
  const nodeByToken = new Map<string, MappingNode>();
  const nodeByWikiToken = new Map<string, MappingNode>();
  for (const n of nodes) {
    nodeByToken.set(n.obj_token, n);
    nodeByWikiToken.set(displayNodeKey(n), n);
  }

  const childrenByParent = new Map<string | null, MappingNode[]>();
  for (const n of nodes) {
    const key = n.parent_node_token ?? null;
    const arr = childrenByParent.get(key) ?? [];
    arr.push(n);
    childrenByParent.set(key, arr);
  }
  // Sort: sortOrder asc (non-null first), fallback by title.
  for (const [k, arr] of childrenByParent) {
    arr.sort(compareTreeNodes);
    childrenByParent.set(k, arr);
  }
  return { childrenByParent, nodeByToken, nodeByWikiToken };
}

/**
 * A configured watched root can itself have a parent outside the subtree
 * returned by the API. Rendering only `parent_node_token === null` silently
 * hid that entire root and all its descendants. Treat an unavailable parent
 * as a logical root while preserving normal in-subtree hierarchy.
 */
export function findRenderableRoots(nodes: MappingNode[]): MappingNode[] {
  const knownWikiNodeTokens = new Set(nodes.map(displayNodeKey));
  return nodes
    .filter((node) => {
      const parentToken = node.parent_node_token;
      return !parentToken || !knownWikiNodeTokens.has(parentToken);
    })
    .sort(compareTreeNodes);
}

/** watchedRoot 分组结果（groupRootsByWatchedRoot 输出）。 */
export interface WatchedRootGroup {
  watchedRoot: WatchedRoot;
  /** 分组内按 URL 匹配到的顶层节点（未做根层级折叠）。 */
  nodes: MappingNode[];
  /** 实际渲染的顶层节点（根节点自身有子节点时提升其子节点）。 */
  displayNodes: MappingNode[];
}

/**
 * v0.2.0 structure-align Phase D (D1)：顶层节点按 watchedRoot 分组。
 * dashboard-root-missing 纵深防御（2026-11）：
 *   - 未匹配任何配置根 URL 的非空 watched_root_url（历史漂移/旧客户端输出）
 *     一律并入「未分类」，不再从树上静默消失；NULL URL 行为不变。
 *   - 配置根即使暂时没有成员节点也保留分组（空组由渲染层显示空态
 *     提示），不再被 filter 丢弃——「已启用但未检测/未同步」是配置事实，
 *     不是应当抹掉的展示噪音。
 * 抽成独立纯函数供组件与单测共用（逻辑与原 useMemo 体一致）。
 */
export function groupRootsByWatchedRoot(
  roots: MappingNode[],
  watchedRoots: WatchedRoot[] | undefined,
  tree: TreeBucket,
): { groups: WatchedRootGroup[]; unclassified: MappingNode[] } | null {
  if (!watchedRoots || watchedRoots.length === 0) {
    return null;
  }
  const configuredUrls = new Set(watchedRoots.map((wr) => wr.url));
  const byUrl = new Map<string, MappingNode[]>();
  const unclassified: MappingNode[] = [];
  for (const r of roots) {
    const url = r.watched_root_url;
    if (url && configuredUrls.has(url)) {
      const arr = byUrl.get(url) ?? [];
      arr.push(r);
      byUrl.set(url, arr);
    } else {
      unclassified.push(r);
    }
  }
  const groups = watchedRoots.map((wr) => {
    const raw = byUrl.get(wr.url) ?? [];
    // 根 URL 层级不显示（2026-08 需求）：分组内若含 watched root 节点自身
    // （wiki_node_token === wr.nodeToken，与分组头同名重复）且其有子节点，
    // 隐藏该层级、把子节点提升为分组顶层；无子节点的根节点本身就是文档
    // （如 [必读] 研发规范 README），保留显示，否则分组会空。
    const displayNodes = raw.flatMap((n) => {
      if (n.wiki_node_token && n.wiki_node_token === wr.nodeToken) {
        const kids = tree.childrenByParent.get(n.wiki_node_token) ?? [];
        if (kids.length > 0) return kids;
      }
      return [n];
    });
    return { watchedRoot: wr, nodes: raw, displayNodes };
  });
  return { groups, unclassified };
}

export function NodeTreeView({
  nodes: nodesProp,
  selectedToken,
  onSelect,
  onSyncNode,
  onOpenFolder,
  onCopyLocalPath,
  onRefreshed,
  businessMarksByToken,
  orphanPaths,
  className = '',
  watchedRoots,
  customFolders,
  onQuickAdd,
  focusRequest,
  onDeleteDoc,
  onBatchAction,
  latestMoveByToken,
  selectionVersion = 0,
}: NodeTreeViewProps) {
  const [nodes, setNodes] = useState<MappingNode[]>(nodesProp ?? []);
  const [loading, setLoading] = useState<boolean>(!nodesProp);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<TreeFilter>('all');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // v0.2.4: watchedRoot 分组（根目录）可收起；key 为 watchedRoot.url。默认展开，点击分组标题切换。
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  // 书签条分组过滤（2026-08）：key 为 watchedRoot.url / UNCLASSIFIED_KEY /
  // CUSTOM_ARCHIVE_KEY；null = 显示全部。选中后树体只渲染该分组内容，
  // 再次点击同一书签恢复全部。
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);
  const toast = useToast();
  const [multiMode, setMultiMode] = useState(false);
  const [chosen, setChosen] = useState(new Set<string>());
  const selectionAnchor = useRef<string | null>(null);
  const [includeChildren, setIncludeChildren] = useState(true);
  const selectionForest = useMemo(() => {
    const records = new Map(nodes.map((node) => [node.obj_token, node]));
    for (const folder of customFolders ?? []) for (const doc of folder.docs) if (!records.has(doc.objToken)) records.set(doc.objToken, { obj_token: doc.objToken, wiki_node_token: null, parent_node_token: null } as MappingNode);
    return [...records.values()];
  }, [nodes, customFolders]);
  const selectionScope = useMemo(() => createSelectionResolver(selectionForest), [selectionForest]);
  useEffect(() => { setChosen(new Set()); selectionAnchor.current = null; }, [selectionVersion]);
  useEffect(() => { const valid = new Set(selectionForest.map((node) => node.obj_token)); setChosen((old) => [...old].every((token) => valid.has(token)) ? old : new Set([...old].filter((token) => valid.has(token)))); }, [selectionForest]);
  const selectionFor = (token: string) => {
    const scope = includeChildren ? selectionScope([token]) : [token];
    const count = scope.filter((item) => chosen.has(item)).length;
    return { selected: count, total: scope.length, onChange: (modifiers: SelectionModifiers) => handleSelection(token, modifiers, true) };
  };
  const [contextMenu, setContextMenu] = useState<SourceMenuTarget | null>(null);
  const closeMenu = useCallback(() => setContextMenu(null), []);
  const [reorderBusy, setReorderBusy] = useState(false);
  const branchRefs = useRef(new Map<string, HTMLDivElement>());
  const dropRef = useRef<{ objToken: string; position: 'before' | 'after' } | null>(null);
  const leaveTimer = useRef<number | null>(null);
  const dragState = useRef<{ dragged: MappingNode | null }>({ dragged: null });
  // v0.2.9：常驻挂载可见性门控用的根元素引用（见键盘导航 effect）。
  const rootRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState<{ objToken: string; position: 'before' | 'after' } | null>(null);
  const [draggingToken, setDraggingToken] = useState<string | null>(null);

  const fetchTree = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getMappingTree();
      setNodes(data);
      onRefreshed?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载节点树失败';
      setError(msg);
      appLogger.error('node-tree', 'getMappingTree failed', err);
      toast.push({ type: 'error', message: '节点树加载失败', hint: msg });
    } finally {
      setLoading(false);
    }
  }, [toast, onRefreshed]);

  // Initial fetch (only when no props supplied).
  useEffect(() => {
    if (nodesProp === undefined) {
      void fetchTree();
    }
  }, [nodesProp, fetchTree]);

  // Keep nodes synced when parent supplies them.
  useEffect(() => {
    if (nodesProp !== undefined) setNodes(nodesProp);
  }, [nodesProp]);

  const displayHierarchy = useMemo(() => recoverDisplayHierarchy(nodes), [nodes]);
  const displayNodes = displayHierarchy.nodes;
  const tree = useMemo(() => buildTree(displayNodes), [displayNodes]);
  const roots = useMemo(() => findRenderableRoots(displayNodes), [displayNodes]);

  // Default expand logical roots and any node with changed/error status up to
  // depth 2 so changed nodes are visible.
  // 仅首载应用一次（didInitExpandRef）：此后用户主动收起/切换分组时清空
  // expanded 后，节点刷新（nodes/tree 变化）不得再触发默认展开，否则
  // 「只看一级」会被静默覆盖（2026-08 实测问题）。
  const didInitExpandRef = useRef(false);
  useEffect(() => {
    if (didInitExpandRef.current) return;
    if (nodes.length === 0) return;
    didInitExpandRef.current = true;
    setExpanded(() => {
      const next = new Set<string>();
      for (const r of roots) {
        if (r.has_child) next.add(r.obj_token);
      }
      // Also expand parents that contain changed/error children.
      for (const n of displayNodes) {
        if (n.status === 'changed' || n.status === 'error' || n.cloud_deleted === 1) {
          // expand the immediate parent.
          // parent_node_token is the parent's wiki_node_token (feishu form),
          // so look up via nodeByWikiToken. Fall back to nodeByToken for
          // legacy callers that still pass obj_token as parent identifier.
          let p = n.parent_node_token;
          // walk up two levels max
          let depth = 0;
          while (p && depth < 2) {
            const parent = tree.nodeByWikiToken.get(p) ?? tree.nodeByToken.get(p);
            if (!parent) break;
            // expanded set is keyed by obj_token (see renderNode), so add
            // the parent's obj_token — NOT its wiki_node_token. Earlier code
            // added the raw parent_node_token (wiki form), which never
            // matched expanded.has(node.obj_token) and silently no-op'd.
            next.add(parent.obj_token);
            p = parent.parent_node_token ?? null;
            depth++;
          }
        }
      }
      return next;
    });
  }, [nodes, displayNodes, tree, roots]);

  // Filter + search match set
  const matchedTokens = useMemo(() => {
    const result = new Set<string>();
    const q = search.trim().toLowerCase();
    for (const n of displayNodes) {
      // Filter
      if (filter === 'changed' && !(n.status === 'changed' || n.cloud_deleted === 1)) continue;
      if (filter === 'error' && n.status !== 'error') continue;
      // P1-1 fix: orphan filter previously matched `local_path.includes('orphan')`
      // or `status === 'placeholder'`, both unreliable. The true source of truth
      // is `_index.json.orphan_files` (surfaced via the OrphanFileAlert component
      // and passed in here as `orphanPaths`). Nodes in the tree generally have a
      // valid obj_token (orphans are excluded from /api/mapping/tree), so this
      // filter is mostly informational; the dedicated OrphanFileAlert is the
      // authoritative UI for listing orphan files.
      if (filter === 'orphan') {
        if (!orphanPaths || orphanPaths.size === 0) continue;
        if (!orphanPaths.has(n.local_path)) continue;
      }
      // Search
      if (q && !n.title.toLowerCase().includes(q)) continue;
      result.add(n.obj_token);
      // Auto-expand ancestor path on search match.
      // 过滤态（包括仅过滤器、无搜索词）同样记录祖先链（__expand__ 前缀），
      // 供下方 visibleTokens 渲染层级路径；自动展开 effect 仍以 search 非空
      // 为门槛，因此「搜索命中自动展开祖先」的现有行为不变。
      if (q || filter !== 'all') {
        let p = n.parent_node_token;
        while (p) {
          // parent_node_token is wiki_node_token form; resolve to the actual
          // parent node to add its obj_token (expanded set is keyed by obj_token).
          const parent = tree.nodeByWikiToken.get(p) ?? tree.nodeByToken.get(p);
          if (!parent) break;
          result.add(`__expand__${parent.obj_token}`);
          p = parent.parent_node_token ?? null;
        }
      }
    }
    return result;
  }, [displayNodes, filter, search, tree, orphanPaths]);

  // 是否处于过滤态：搜索词非空，或选择了非「全部」过滤器。
  const isFiltering = search.trim() !== '' || filter !== 'all';

  // 可见性集合（renderNode / watchedRoot 分组渲染 / 底部统计行共用的唯一
  // 可见性判定；后续键盘上下键导航也应以此计算可见节点）：
  // - 返回 null：未处于过滤态（search 为空且 filter==='all'），所有节点可见；
  // - 否则为「匹配节点 + 其祖先链」的 obj_token 集合。matchedTokens 中无前缀
  //   条目为匹配节点，`__expand__` 前缀条目为匹配节点的祖先（祖先仅用于
  //   展示层级路径）。不在集合中的节点整行跳过，其子树一并隐藏。
  const visibleTokens = useMemo<Set<string> | null>(() => {
    if (!isFiltering) return null;
    const set = new Set<string>();
    for (const t of matchedTokens) {
      set.add(t.startsWith('__expand__') ? t.slice('__expand__'.length) : t);
    }
    return set;
  }, [isFiltering, matchedTokens]);

  // 过滤态下的匹配节点数（不含祖先链），用于底部统计行。
  const matchCount = useMemo(() => {
    if (!isFiltering) return nodes.length;
    let count = 0;
    for (const t of matchedTokens) {
      if (!t.startsWith('__expand__')) count++;
    }
    return count;
  }, [isFiltering, matchedTokens, nodes.length]);

  useEffect(() => {
    if (search.trim()) {
      const toExpand = new Set<string>();
      for (const t of matchedTokens) {
        if (t.startsWith('__expand__')) toExpand.add(t.slice('__expand__'.length));
      }
      if (toExpand.size > 0) {
        setExpanded((prev) => {
          const next = new Set(prev);
          for (const t of toExpand) next.add(t);
          return next;
        });
      }
    }
  }, [search, matchedTokens]);

  const handleToggle = (objToken: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(objToken)) next.delete(objToken);
      else next.add(objToken);
      return next;
    });
  };

  // 同层前/后插入：命中子树归到同级祖先，落点以同步ref为准。
  const clearDrag = () => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    dropRef.current = null; dragState.current.dragged = null;
    setDragOver(null); setDraggingToken(null);
  };
  const hasNodeMenu = onDeleteDoc || onSyncNode || onOpenFolder || onCopyLocalPath;
  const openNodeMenu = (e: React.MouseEvent, node: MappingNode) => {
    if (!hasNodeMenu) return;
    e.preventDefault(); e.stopPropagation(); onSelect(node.obj_token);
    // P2-S7 移出入口本地资格（watchedRoot 成员叶子；服务端八分支兜底）：
    // 结构树成员 = wiki_node_token 非空；叶子 = 云端无子且本地未观测到子行。
    setContextMenu({
      objToken: node.obj_token,
      title: node.title,
      localPath: node.local_path,
      canSync: cloudMoveFace(latestMoveByToken?.get(node.obj_token)) != null || node.status === 'changed' || node.cloud_deleted === 1,
      x: e.clientX,
      y: e.clientY,
    });
  };
  const handleDragStart = (e: React.DragEvent, node: MappingNode) => {
    if (reorderBusy || multiMode || !node.wiki_node_token || displayHierarchy.inferred.has(node.obj_token)) { e.preventDefault(); return; }
    closeMenu(); clearDrag(); dragState.current.dragged = node; setDraggingToken(node.obj_token);
    e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', node.obj_token);
  };
  const resolveDrop = (e: React.DragEvent, node: MappingNode) => {
    const dragged = dragState.current.dragged;
    if (!dragged) return null;
    if (!node.wiki_node_token || displayHierarchy.inferred.has(node.obj_token)) return null;
    const target = siblingDropTarget(dragged, node, tree.nodeByWikiToken);
    if (!target) return null;
    const rect = branchRefs.current.get(target.obj_token)?.getBoundingClientRect();
    if (!rect) return null;
    return { target, position: insertionSide(e.clientY, rect, dropRef.current?.objToken === target.obj_token ? dropRef.current.position : undefined) };
  };
  const handleDragOver = (e: React.DragEvent, node: MappingNode) => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    const drop = resolveDrop(e, node);
    if (!drop) { e.dataTransfer.dropEffect = 'none'; dropRef.current = null; setDragOver((old) => old ? null : old); return; }
    e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move';
    const next = { objToken: drop.target.obj_token, position: drop.position };
    dropRef.current = next;
    setDragOver((old) => old?.objToken === next.objToken && old.position === next.position ? old : next);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    if (e.relatedTarget instanceof Node && rootRef.current?.contains(e.relatedTarget)) return;
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => { dropRef.current = null; setDragOver(null); }, 100);
  };
  const handleDrop = async (e: React.DragEvent, node: MappingNode) => {
    e.preventDefault(); e.stopPropagation();
    const dragged = dragState.current.dragged; const drop = resolveDrop(e, node); clearDrag();
    if (!dragged || !drop || reorderBusy) return;
    const parent = dragged.parent_node_token ?? null;
    const reorderedTokens = reorderSiblings(tree.childrenByParent.get(parent) ?? [], dragged, drop.target, drop.position);
    if (!reorderedTokens) return;
    const positions = new Map(reorderedTokens.map((token, i) => [token, i]));
    setNodes((prev) => prev.map((n) => positions.has(n.obj_token) ? { ...n, sortOrder: positions.get(n.obj_token)! } : n));
    setReorderBusy(true);
    try {
      await reorderMapping({ parent_node_token: parent, ordered_obj_tokens: reorderedTokens });
      toast.push({ type: 'info', message: '已调整同级文档顺序' });
    } catch (err) {
      toast.push({ type: 'error', message: '调整顺序失败', hint: err instanceof Error ? err.message : '' });
      await fetchTree();
    } finally { setReorderBusy(false); }
  };

  // ---- Recursive render ----
  const renderNode = (node: MappingNode, level: number): React.ReactNode => {
    // 过滤态：不在可见集合（匹配节点 + 祖先链）中的节点整行跳过，
    // 其子树也不再渲染（可见子级过滤见下方 visibleChildren）。
    if (visibleTokens !== null && !visibleTokens.has(node.obj_token)) return null;
    // Feishu parent-child chain uses wiki_node_token as the key:
    // a child's parent_node_token points to the parent's wiki_node_token
    // (NOT obj_token). For local-only nodes (wiki_node_token null), there
    // is no feishu-side parent linkage, so they can only be roots.
    const childKey = displayNodeKey(node);
    const children = tree.childrenByParent.get(childKey) ?? [];
    // 过滤态下只递归可见子级；非过滤态与原逻辑一致（渲染全部子级）。
    const visibleChildren =
      visibleTokens === null
        ? children
        : children.filter((c) => visibleTokens.has(c.obj_token));
    // 过滤态下以可见子级数决定展开箭头，避免出现「展开后为空」的误导；
    // 非过滤态保持原判定（node.has_child || children.length > 0）。
    const hasChildren =
      visibleTokens === null
        ? node.has_child || children.length > 0
        : visibleChildren.length > 0;
    const isExpanded = expanded.has(node.obj_token);
    const marks = businessMarksByToken?.[node.obj_token];

    return (
      <div key={node.obj_token} data-tree-branch={node.obj_token} className="relative" ref={(element) => { if (element) branchRefs.current.set(node.obj_token, element); else branchRefs.current.delete(node.obj_token); }}>
        {dragOver?.objToken === node.obj_token ? <div className="tree-drop-indicator" data-insert-position={dragOver.position} style={{ left: Math.min(8 + level * 8, 40), [dragOver.position === 'before' ? 'top' : 'bottom']: 0 }} /> : null}
        <TreeNode
          node={node}
          level={level}
          expanded={isExpanded}
          selected={selectedToken === node.obj_token}
          hasChildren={hasChildren}
          businessMarks={marks}
          cloudMoveFace={cloudMoveFace(latestMoveByToken?.get(node.obj_token))}
          onToggle={handleToggle}
          onSelect={handleRowClick}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          isDragging={draggingToken === node.obj_token}
          onDragEnd={clearDrag}
          onContextMenu={openNodeMenu}
          reorderBusy={reorderBusy || multiMode || !node.wiki_node_token || displayHierarchy.inferred.has(node.obj_token)}
          selection={multiMode ? selectionFor(node.obj_token) : undefined}
        />
        {hasChildren && isExpanded && (
          <div>{visibleChildren.map((c) => renderNode(c, level + 1))}</div>
        )}
      </div>
    );
  };

  // v0.2.0 structure-align Phase D (D1): group roots by watchedRoot when
  // watchedRoots are provided. Roots that have a watched_root_url are
  // rendered under their watchedRoot's display_name header; roots without
  // a watched_root_url fall through to an "未分类" group at the end.
  // dashboard-root-missing (2026-11)：未匹配配置 URL 的非空 bucket 同样进
  // 「未分类」；空分组保留组头（详见 groupRootsByWatchedRoot 注释）。
  const groupedRoots = useMemo(
    () => groupRootsByWatchedRoot(roots, watchedRoots, tree),
    [roots, watchedRoots, tree],
  );

  const selectionCandidates = useMemo(() => {
    const output = new Set<string>();
    const walk = (initial: MappingNode[]) => {
      const queue = [...initial];
      for (let i = 0; i < queue.length; i++) {
        const node = queue[i]; if (output.has(node.obj_token) || (visibleTokens && !visibleTokens.has(node.obj_token))) continue;
        output.add(node.obj_token); queue.push(...(tree.childrenByParent.get(displayNodeKey(node)) ?? []));
      }
    };
    if (groupedRoots) {
      for (const group of groupedRoots.groups) if (!activeGroupKey || activeGroupKey === group.watchedRoot.url) walk(group.displayNodes);
      if (!activeGroupKey || activeGroupKey === UNCLASSIFIED_KEY) walk(groupedRoots.unclassified);
    } else if (activeGroupKey !== CUSTOM_ARCHIVE_KEY) walk(roots);
    if (!activeGroupKey || activeGroupKey === CUSTOM_ARCHIVE_KEY) for (const folder of customFolders ?? []) for (const doc of folder.docs) if (doc.title.toLowerCase().includes(search.trim().toLowerCase())) output.add(doc.objToken);
    return [...output].filter((token) => !tree.nodeByToken.has(token) || matchedTokens.has(token));
  }, [groupedRoots, roots, activeGroupKey, visibleTokens, matchedTokens, tree, customFolders, search]);
  const contextTokens = contextMenu && chosen.has(contextMenu.objToken) ? [...chosen] : contextMenu ? [contextMenu.objToken] : [];

  // ------------------------------------------------------------------
  // 键盘上下键导航（v0.2.8）：按渲染顺序前序 DFS 收集「当前可见且已
  // 渲染」的节点行（折叠节点的后代、被 visibleTokens 隐藏的节点都跳过），
  // ArrowUp/ArrowDown 在其中移动选中项，选中变化联动中部预览面板。
  // 自定义归档文档行不在导航序列内（其 DOM 在树之后、数据源不同）。
  // ------------------------------------------------------------------
  const navigableTokens = useMemo(() => {
    const out: string[] = [];
    const isVisible = (n: MappingNode) =>
      visibleTokens === null || visibleTokens.has(n.obj_token);
    const walk = (n: MappingNode) => {
      if (!isVisible(n)) return;
      out.push(n.obj_token);
      if (!expanded.has(n.obj_token)) return;
      const childKey = displayNodeKey(n);
      const children = tree.childrenByParent.get(childKey) ?? [];
      for (const c of children) walk(c);
    };
    if (groupedRoots) {
      for (const g of groupedRoots.groups) {
        // 分组过滤态下非选中分组不参与键盘导航（与树体渲染口径一致）。
        if (activeGroupKey && g.watchedRoot.url !== activeGroupKey) continue;
        if (collapsedGroups.has(g.watchedRoot.url)) continue;
        for (const r of g.displayNodes) walk(r);
      }
      if (
        (!activeGroupKey || activeGroupKey === UNCLASSIFIED_KEY) &&
        !collapsedGroups.has(UNCLASSIFIED_KEY)
      ) {
        for (const r of groupedRoots.unclassified) walk(r);
      }
    } else {
      for (const r of roots) walk(r);
    }
    return out;
  }, [groupedRoots, roots, tree, expanded, collapsedGroups, visibleTokens, activeGroupKey]);

  // Range selection uses exactly the displayed rows, including expanded archive groups.
  const selectableRows = useMemo(() => {
    const rows: string[] = [];
    if (!activeGroupKey || activeGroupKey === CUSTOM_ARCHIVE_KEY) {
      for (const folder of customFolders ?? []) if (!collapsedGroups.has(`custom:${folder.id}`)) {
        for (const doc of folder.docs) if (doc.title.toLowerCase().includes(search.trim().toLowerCase())) rows.push(doc.objToken);
      }
    }
    rows.push(...navigableTokens);
    return [...new Set(rows)];
  }, [navigableTokens, activeGroupKey, customFolders, collapsedGroups, search]);
  const handleSelection = (token: string, modifiers: SelectionModifiers, checkbox = false) => {
    const result = applySelectionGesture(chosen, token, selectionAnchor.current, selectableRows,
      (tokens) => includeChildren ? selectionScope(tokens) : [...tokens], modifiers, checkbox);
    selectionAnchor.current = result.anchor;
    setChosen(result.chosen);
  };
  const handleRowClick = (token: string, event: React.MouseEvent) => {
    if (multiMode) { event.preventDefault(); handleSelection(token, event); }
    if (!multiMode || (!event.shiftKey && !event.metaKey && !event.ctrlKey)) onSelect(token);
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      // v0.2.9 常驻挂载门控：主区切换后本组件只是被 hidden（不卸载），
      // 隐藏状态下 offsetParent 为 null，此时不得后台响应方向键。
      if (rootRef.current && rootRef.current.offsetParent === null) return;
      // 输入框 / 下拉框 / 可编辑区域内不劫持方向键。
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (navigableTokens.length === 0) return;
      e.preventDefault();
      const idx = selectedToken ? navigableTokens.indexOf(selectedToken) : -1;
      const nextIdx =
        e.key === 'ArrowDown'
          ? idx < 0
            ? 0
            : Math.min(idx + 1, navigableTokens.length - 1)
          : idx < 0
            ? 0
            : Math.max(idx - 1, 0);
      const token = navigableTokens[nextIdx];
      if (token && token !== selectedToken) {
        onSelect(token);
        // 等选中态渲染后把目标行滚入可视区。
        requestAnimationFrame(() => {
          document
            .querySelector(`[data-node-token="${CSS.escape(token)}"]`)
            ?.scrollIntoView({ block: 'nearest' });
        });
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigableTokens, selectedToken, onSelect]);

  // 自定义归档文档行的类型图标（与 TreeNode 同一映射，视觉一致）。
  const CUSTOM_DOC_ICON: Record<string, typeof FileText> = {
    docx: FileText,
    sheet: Table,
    bitable: Table,
    pptx: FileType,
    slides: FileType,
    unknown: FileType,
  };

  // 自定义归档分组：按搜索词过滤文档（与树搜索行为一致）。
  const customQuery = search.trim().toLowerCase();
  const renderCustomArchive = () => {
    if (!customFolders || customFolders.length === 0) return null;
    return (
      <div className="mt-3" data-group-header={CUSTOM_ARCHIVE_KEY}>
        <div className="px-2 py-1.5 text-[11px] text-ink-faint font-sans-ui border-b border-line/40 flex items-center gap-1.5">
          <FolderArchive className="w-3 h-3 text-ink-faint shrink-0" />
          自定义归档
        </div>
        {customFolders.map((folder) => {
          const groupKey = `custom:${folder.id}`;
          const groupCollapsed = collapsedGroups.has(groupKey);
          const visibleDocs = customQuery
            ? folder.docs.filter((d) => d.title.toLowerCase().includes(customQuery))
            : folder.docs;
          return (
            <div key={folder.id} className="mb-1">
              <div
                role="button"
                tabIndex={0}
                aria-expanded={!groupCollapsed}
                onClick={() => toggleGroup(groupKey)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleGroup(groupKey);
                  }
                }}
                className="px-2 py-1.5 border-b border-line/40 flex items-center gap-2 cursor-pointer select-none hover:bg-paper-2/60"
              >
                <ChevronRight
                  className={`w-3.5 h-3.5 text-ink-faint shrink-0 transition-transform ${groupCollapsed ? '' : 'rotate-90'}`}
                />
                <Folder className="w-4 h-4 text-seal shrink-0" />
                <span
                  className="min-w-0 flex-1 text-sm font-medium text-ink truncate"
                  style={{ fontFamily: 'var(--kai)' }}
                  title={folder.localRelPath}
                >
                  {folder.name}
                </span>
                <span className="ml-auto text-[10px] text-ink-faint font-sans-ui shrink-0">
                  {folder.docs.length} 篇
                </span>
              </div>
              {!groupCollapsed && (
                <div>
                  {visibleDocs.length === 0 ? (
                    <p className="px-8 py-1.5 text-[11px] text-ink-faint font-sans-ui">
                      {customQuery ? '无匹配文档' : '（空文件夹）'}
                    </p>
                  ) : (
                    visibleDocs.map((doc) => {
                      const TypeIcon = CUSTOM_DOC_ICON[doc.objType] ?? FileType;
                      const selected = selectedToken === doc.objToken;
                      return (
                        <div
                          key={doc.objToken}
                          data-doc-token={doc.objToken}
                          role="treeitem"
                          aria-selected={multiMode ? chosen.has(doc.objToken) : selected}
                          tabIndex={0}
                          onContextMenu={(e) => { if (!hasNodeMenu) return; e.preventDefault(); e.stopPropagation(); onSelect(doc.objToken); setContextMenu({ objToken: doc.objToken, title: doc.title, localPath: doc.localRelPath, canSync: false, x: e.clientX, y: e.clientY }); }}
                          onClick={(e) => handleRowClick(doc.objToken, e)}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              if (multiMode) handleSelection(doc.objToken, e); else onSelect(doc.objToken);
                            }
                          }}
                          className={`relative ${multiMode ? 'select-none' : ''} flex min-w-0 items-center gap-2 h-8 overflow-hidden pr-2.5 rounded-sm cursor-pointer transition-colors ${
                            (multiMode ? chosen.has(doc.objToken) : selected) ? 'bg-[rgba(158,43,37,0.04)]' : 'hover:bg-paper-2'
                          } focus:outline-none focus-visible:ring-1 focus-visible:ring-seal/50 ${selected ? 'before:absolute before:left-0 before:top-0 before:bottom-0 before:w-0.5 before:bg-seal' : ''}`}
                          style={{ paddingLeft: 16 }}
                        >
                          {multiMode ? <TreeSelectionBox title={doc.title} {...selectionFor(doc.objToken)} /> : null}
                          <TypeIcon className="w-3.5 h-3.5 text-ink-soft shrink-0" />
                          <span
                            className="min-w-0 flex-1 truncate text-[12px] text-ink"
                            style={{ fontFamily: 'var(--serif)' }}
                            title={doc.title}
                          >
                            {doc.title}
                          </span>
                          {normalizeExternalUrl(doc.originalLink) && <a
                            href={normalizeExternalUrl(doc.originalLink)!}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            aria-label="在飞书中打开"
                            className="shrink-0 text-[10px] text-ink-faint hover:text-seal font-sans-ui"
                          >
                            原文
                          </a>}
                          {onDeleteDoc && (
                            <button
                              type="button"
                              aria-label="删除本地节点"
                              title="删除本地节点（文件移入 .trash-bin，可找回）"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteDoc({ objToken: doc.objToken, title: doc.title });
                              }}
                              className="shrink-0 text-ink-faint/70 hover:text-seal-2 transition-colors"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  // 外部跳转导航请求：nonce 变化即触发一次。目标分组不存在（如新添加的
  // 根 URL 尚未检测到内容）时不切分组过滤，避免把树体清空。
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.kind === 'group') {
      const key = focusRequest.key;
      const exists =
        key === CUSTOM_ARCHIVE_KEY ||
        key === UNCLASSIFIED_KEY ||
        (groupedRoots?.groups.some((g) => g.watchedRoot.url === key) ?? false);
      if (exists) {
        setActiveGroupKey(key);
        setCollapsedGroups((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
      requestAnimationFrame(() => {
        document
          .querySelector(`[data-group-header="${CSS.escape(key)}"]`)
          ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      return;
    }
    // custom-doc：切到自定义归档分组、展开目标文件夹、选中并滚动定位。
    setActiveGroupKey(CUSTOM_ARCHIVE_KEY);
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      next.delete(`custom:${focusRequest.folderId}`);
      return next;
    });
    onSelect?.(focusRequest.objToken);
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-doc-token="${CSS.escape(focusRequest.objToken)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    // 仅以 nonce 为触发信号；groupedRoots/onSelect 读最新渲染轮的值即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.nonce]);

  // ----- Loading / error / empty states -----
  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // 根目录书签条：点击书签 → 只看该分组（再次点击同一书签恢复全部）。
  // 切换时收敛到一级视图（2026-08 需求）：
  // - 节点展开态清空——各分组只展示顶层节点（根 URL 下一级），下级不自动展开；
  // - 分组区块保持展开（保证顶层节点可见）；
  // - 自定义归档只展示一级目录（文件夹全部收起）。
  const selectGroup = (key: string) => {
    const next = activeGroupKey === key ? null : key;
    setActiveGroupKey(next);
    setExpanded(new Set());
    setCollapsedGroups((prev) => {
      const nextSet = new Set(prev);
      for (const g of groupedRoots?.groups ?? []) nextSet.delete(g.watchedRoot.url);
      nextSet.delete(UNCLASSIFIED_KEY);
      for (const f of customFolders ?? []) nextSet.add(`custom:${f.id}`);
      return nextSet;
    });
    if (next === null) return;
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-group-header="${CSS.escape(key)}"]`)
        ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  };
  let body: React.ReactNode;
  if (loading && nodes.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-2 py-10">
        <RefreshCw className="w-6 h-6 text-seal animate-spin" />
        <p className="text-sm text-ink-soft">加载节点树…</p>
      </div>
    );
  } else if (error && nodes.length === 0) {
    body = (
      <EmptyState
        icon={<AlertTriangle className="w-8 h-8 text-seal-2" />}
        title="节点树加载失败"
        description={error}
        action={{ label: '重试', onClick: fetchTree }}
      />
    );
  } else if (
    roots.length === 0 &&
    (!customFolders || customFolders.length === 0) &&
    // Review F01 (2026-11)：存在配置根（watchedRoots 非空）时全空数据集
    // 不再走全局「尚未索引」空态——首次安装已配置根但未检测/未同步正是
    // 新用户场景，应进入分组渲染展示根组头与空态提示；仅无任何配置根、
    // 无节点且无归档时才提示用户去配置。
    (!watchedRoots || watchedRoots.length === 0)
  ) {
    body = (
      <EmptyState
        icon={<AlertTriangle className="w-8 h-8 text-ink-faint" />}
        title="知识库尚未索引"
        description="请先在设置中配置本地根目录与飞书根 URL，然后点击「刷新索引」。"
      />
    );
  } else {
    const changedCount = nodes.filter(
      (n) => n.status === 'changed' || n.cloud_deleted === 1,
    ).length;
    // 过滤态下，「未分类」区块同样只保留可见根节点（无可见节点则整体隐藏）；
    // 非过滤态为 groupedRoots.unclassified 原数组，行为不变。
    const visibleUnclassified =
      groupedRoots === null || visibleTokens === null
        ? (groupedRoots?.unclassified ?? [])
        : groupedRoots.unclassified.filter((r) => visibleTokens.has(r.obj_token));
    body = (
      <>
        <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto scrollbar-thin pr-1">
          {isFiltering && matchCount === 0 && (
            <p className="px-2 py-6 text-center text-xs text-ink-faint font-sans-ui">
              无匹配节点
            </p>
          )}
          {(!activeGroupKey || activeGroupKey === CUSTOM_ARCHIVE_KEY) &&
            renderCustomArchive()}
          {groupedRoots ? (
            <>
              {(activeGroupKey
                ? groupedRoots.groups.filter(
                    (g) => g.watchedRoot.url === activeGroupKey,
                  )
                : groupedRoots.groups
              ).map((g) => {
                const groupKey = g.watchedRoot.url;
                const groupCollapsed = collapsedGroups.has(groupKey);
                // 过滤态下只保留可见根节点（匹配节点 + 祖先链）；无任何
                // 可见节点的分组整体隐藏，避免空分组误导。
                // 非过滤态保留组头（dashboard-root-missing 2026-11）：配置根
                // 已存在但未检测/未同步是配置事实，空组显示空态提示行，
                // 不再从总览上消失。
                const visibleGroupNodes =
                  visibleTokens === null
                    ? g.displayNodes
                    : g.displayNodes.filter((r) => visibleTokens.has(r.obj_token));
                if (visibleTokens !== null && visibleGroupNodes.length === 0) return null;
                return (
                  <div key={groupKey} className="mb-2">
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={!groupCollapsed}
                      onClick={() => toggleGroup(groupKey)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleGroup(groupKey);
                        }
                      }}
                      className="sticky top-0 z-10 min-w-0 bg-card-bg/95 backdrop-blur-sm px-2 py-1.5 border-b border-line/60 flex items-center gap-2 cursor-pointer select-none"
                      data-group-header={groupKey}
                    >
                      <ChevronRight
                        className={`w-3.5 h-3.5 text-ink-faint shrink-0 transition-transform ${groupCollapsed ? '' : 'rotate-90'}`}
                      />
                      <Cloud className="w-4 h-4 text-seal shrink-0" />
                      <span
                        className="min-w-0 flex-1 text-sm font-medium text-ink truncate"
                        style={{ fontFamily: 'var(--kai)' }}
                        title={g.watchedRoot.url}
                      >
                        {g.watchedRoot.displayName || g.watchedRoot.title || g.watchedRoot.localDir}
                      </span>
                      <span className="ml-auto text-[10px] text-ink-faint font-sans-ui shrink-0">
                        {visibleGroupNodes.length} 项
                      </span>
                    </div>
                    {!groupCollapsed &&
                      (visibleGroupNodes.length === 0 ? (
                        <div
                          className="px-6 py-2 text-[11px] text-ink-faint font-sans-ui select-none"
                          data-empty-root-group="true"
                        >
                          尚无文档（未检测或未同步）
                        </div>
                      ) : (
                        visibleGroupNodes.map((r) => renderNode(r, 1))
                      ))}
                  </div>
                );
              })}
              {visibleUnclassified.length > 0 &&
                (!activeGroupKey || activeGroupKey === UNCLASSIFIED_KEY) && (
                <div className="mt-3">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={!collapsedGroups.has(UNCLASSIFIED_KEY)}
                    onClick={() => toggleGroup(UNCLASSIFIED_KEY)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleGroup(UNCLASSIFIED_KEY);
                      }
                    }}
                    className="px-2 py-1.5 text-[11px] text-ink-faint font-sans-ui border-b border-line/40 flex items-center gap-1.5 cursor-pointer select-none"
                    data-group-header={UNCLASSIFIED_KEY}
                  >
                    <ChevronRight
                      className={`w-3 h-3 text-ink-faint shrink-0 transition-transform ${collapsedGroups.has(UNCLASSIFIED_KEY) ? '' : 'rotate-90'}`}
                    />
                    未分类（未绑定/未匹配 watchedRoot）
                  </div>
                  {!collapsedGroups.has(UNCLASSIFIED_KEY) &&
                    visibleUnclassified.map((r) => renderNode(r, 1))}
                </div>
              )}
            </>
          ) : (
            roots.map((r) => renderNode(r, 0))
          )}
        </div>
        <div className="mt-2 pt-2 border-t border-line/70 text-[11px] text-ink-faint font-sans-ui flex min-w-0 items-center justify-between gap-2 shrink-0 select-none">
          <span
            className="min-w-0 truncate"
            title={
              isFiltering
                ? `匹配 ${matchCount} / ${nodes.length} 节点 · ${changedCount} 变更\n同级拖拽仅调整本地展示顺序 · 不影响飞书结构 · ↑↓ 键切换节点并预览`
                : `${nodes.length} 节点 · ${roots.length} 顶层 · ${changedCount} 变更\n同级拖拽仅调整本地展示顺序 · 不影响飞书结构 · ↑↓ 键切换节点并预览`
            }
          >
            {isFiltering
              ? `匹配 ${matchCount} / ${nodes.length} · ${changedCount} 变更`
              : `${nodes.length} 节点 · ${roots.length} 顶层 · ${changedCount} 变更`}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className="cursor-help text-ink-faint hover:text-ink-soft transition-colors"
              title="同级拖拽仅调整本地展示顺序 · 不影响飞书结构 · ↑↓ 键切换节点并预览"
            >
              <HelpCircle className="w-3.5 h-3.5" />
            </span>
            <button
              type="button"
              onClick={fetchTree}
              className="inline-flex items-center gap-1 text-ink-soft hover:text-seal transition-colors"
            >
              <RefreshCw className="w-3 h-3" />
              刷新
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <div ref={rootRef} className="min-h-0 min-w-0 h-full">
      <SourceNodeMenu target={contextMenu} count={contextTokens.length} onClose={closeMenu}
        onDelete={(doc) => { if (onBatchAction && contextTokens.length > 1) onBatchAction(contextTokens, 'delete'); else onDeleteDoc?.(doc); }}
        onSyncNode={onSyncNode} onCopyLocalPath={onCopyLocalPath} onOpenFolder={onOpenFolder ? (localPath) => {
          if (!localPath) { toast.push({ type: 'warning', message: '该节点尚未同步到本地' }); return; }
          onOpenFolder(localPath);
        } : undefined} />
      <Card variant="default" className={`min-w-0 flex flex-col ${className}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 basis-[120px] items-center gap-2 rounded-md border border-line bg-paper px-2.5 py-1.5 focus-within:border-seal">
          <Search className="w-3.5 h-3.5 text-ink-faint" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索节点…"
            className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-faint focus:outline-none font-sans-ui"
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Filter className="w-3.5 h-3.5 text-ink-faint" />
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value as TreeFilter)}
            className="max-w-[72px] text-xs text-ink-soft bg-paper border border-line rounded-md px-2 py-1.5 font-sans-ui focus:outline-none focus:border-seal"
          >
            {(Object.keys(FILTER_LABEL) as TreeFilter[]).map((f) => (
              <option key={f} value={f}>{FILTER_LABEL[f]}</option>
            ))}
          </select>
          {onBatchAction ? <button type="button" className="text-xs text-seal border border-line rounded px-2 py-1.5" onClick={() => { setMultiMode(!multiMode); setChosen(new Set()); selectionAnchor.current = null; }}>{multiMode ? '退出多选' : '多选'}</button> : null}
          {onQuickAdd && (
            <button
              type="button"
              onClick={onQuickAdd}
              aria-label="快捷添加云文档"
              title="快捷添加云文档到自定义归档"
              className="inline-flex items-center gap-1 text-xs text-seal bg-paper border border-seal/40 rounded-md px-2 py-1.5 font-sans-ui hover:bg-seal hover:text-white transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              添加
            </button>
          )}
        </div>
      </div>
      {multiMode ? <div className="px-3 py-2 border-b border-line bg-paper/50 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs"><span className="text-ink">已选 {chosen.size} 篇</span><button className="text-seal" onClick={() => setChosen((old) => new Set([...old, ...(includeChildren ? selectionScope(selectionCandidates) : selectionCandidates)]))}>全选当前结果</button><button className="text-ink-soft" onClick={() => { setChosen(new Set()); selectionAnchor.current = null; }}>清空</button></div>
        <label className="flex gap-2 items-center text-xs text-ink-soft"><input type="checkbox" aria-label="勾选父节点时包含全部子文档" checked={includeChildren} onChange={(e) => setIncludeChildren(e.target.checked)} />勾选父节点时包含全部子文档</label>
        <p className="text-[11px] text-ink-faint">Shift 连选 · ⌘ / Ctrl 点选增减 · 配合 Shift 追加区间</p>
        <div className="flex gap-3 text-xs"><button className="text-seal-2 disabled:opacity-40" disabled={!chosen.size} onClick={() => onBatchAction?.([...chosen], 'delete')}>批量删除</button><button className="text-seal disabled:opacity-40" disabled={!chosen.size} onClick={() => onBatchAction?.([...chosen], 'block')}>移入屏蔽名单</button></div>
      </div> : null}
      {/*
        根目录书签条（2026-08 行为调整）：分组头的永久可见书签栏。
        点击书签 → 树体只显示该分组内容（再点同一书签或「全部」恢复）；
        书签条本身吸顶常驻，不被展开的分组内容挤掉。
        仅在存在 watchedRoot 分组或自定义归档时渲染。
      */}
      {groupedRoots && (groupedRoots.groups.length > 0 || (customFolders?.length ?? 0) > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-paper/60 px-3 py-1.5">
          {activeGroupKey !== null && (
            <button
              type="button"
              onClick={() => selectGroup(activeGroupKey)}
              title="恢复显示全部分组"
              className="inline-flex items-center gap-1.5 rounded-full border border-seal/60 bg-seal/10 px-2.5 py-1 text-[11px] text-seal font-sans-ui transition-colors hover:bg-seal/20"
            >
              全部
            </button>
          )}
          {groupedRoots.groups.map((g) => {
            const key = g.watchedRoot.url;
            const collapsed = collapsedGroups.has(key);
            const active = activeGroupKey === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => selectGroup(key)}
                title={`${g.watchedRoot.url}\n点击只看该分组；再次点击恢复全部`}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-sans-ui transition-colors ${
                  active
                    ? 'border-seal/60 bg-seal/10 text-seal'
                    : collapsed
                      ? 'border-dashed border-line text-ink-faint hover:border-seal/40 hover:text-seal'
                      : 'border-line bg-card-bg text-ink-soft hover:border-seal/40 hover:text-seal'
                }`}
              >
                <Cloud className={`w-3 h-3 shrink-0 ${collapsed && !active ? '' : 'text-seal'}`} />
                <span className="max-w-[96px] truncate">
                  {g.watchedRoot.displayName || g.watchedRoot.title || g.watchedRoot.localDir}
                </span>
                <span className={active ? 'text-seal/70' : 'text-ink-faint'}>{g.displayNodes.length}</span>
              </button>
            );
          })}
          {groupedRoots.unclassified.length > 0 && (
            <button
              type="button"
              onClick={() => selectGroup(UNCLASSIFIED_KEY)}
              title="未绑定 watchedRoot 的节点\n点击只看该分组；再次点击恢复全部"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-sans-ui transition-colors ${
                activeGroupKey === UNCLASSIFIED_KEY
                  ? 'border-seal/60 bg-seal/10 text-seal'
                  : 'border-line bg-card-bg text-ink-soft hover:border-seal/40 hover:text-seal'
              }`}
            >
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-ink-faint" />
              未分类
              <span className={activeGroupKey === UNCLASSIFIED_KEY ? 'text-seal/70' : 'text-ink-faint'}>{groupedRoots.unclassified.length}</span>
            </button>
          )}
          {(customFolders?.length ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => selectGroup(CUSTOM_ARCHIVE_KEY)}
              title="自定义归档\n点击只看该分组；再次点击恢复全部"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-sans-ui transition-colors ${
                activeGroupKey === CUSTOM_ARCHIVE_KEY
                  ? 'border-seal/60 bg-seal/10 text-seal'
                  : 'border-line bg-card-bg text-ink-soft hover:border-seal/40 hover:text-seal'
              }`}
            >
              <FolderArchive className="w-3 h-3 shrink-0 text-seal" />
              自定义归档
              <span className={activeGroupKey === CUSTOM_ARCHIVE_KEY ? 'text-seal/70' : 'text-ink-faint'}>{customFolders!.length}</span>
            </button>
          )}
        </div>
      )}
      <CardBody className="!p-3 flex-1 overflow-hidden flex flex-col">{body}</CardBody>
      </Card>
    </div>
  );
}
