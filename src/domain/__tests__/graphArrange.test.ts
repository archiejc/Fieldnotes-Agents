import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PatchGraphLayoutRequest } from '../apiTypes';
import { createInitialStudioState, type CanonicalGraphNode, type CanonicalNodeMeta, type DerivedGraphEdge } from '../workspace';
import { mergeWorkspacePreservingUi } from '../../App';
import { GraphLayoutSyncQueue } from '../graphLayoutSync';
import {
  applyLocalGraphLayoutOverlay,
  arrangeByCategory,
  arrangeByRelation,
  boxesOverlap,
  buildNodeBoxes,
  computeTwoRingNudge,
  createEmptyGraphLayoutOverlay,
  estimateNodeFootprint,
  placeNewNodesIncrementally,
  resolveDropCoords,
  resolveFullGraphCoords,
  type DragNudgeState,
} from '../graphArrange';
import { computeGraphNodeMetrics, type NodeCoord } from '../graphLayout';

function makeNode(
  id: string,
  name: string,
  entityTypeId = 'ET-CONCEPT',
  entityTypeName = 'Concept',
  extra?: Partial<CanonicalGraphNode>,
): CanonicalGraphNode {
  return {
    id,
    name,
    entityTypeId,
    entityTypeName,
    color: 'teal',
    modalities: ['document'],
    sourceIds: ['SRC-01'],
    sliceIds: ['SLC-01'],
    verifiedCount: 1,
    suggestedCount: 0,
    mentions: [],
    ...extra,
  };
}

function makeEdge(
  id: string,
  fromNodeId: string,
  toNodeId: string,
  relationLabel = 'relates to',
): DerivedGraphEdge {
  return {
    id,
    relationTypeId: 'RT-LINK',
    relationName: 'RELATES_TO',
    relationLabel,
    fromNodeId,
    toNodeId,
    fromName: fromNodeId,
    toName: toNodeId,
    sourceIds: ['SRC-01'],
    sliceIds: ['SLC-01'],
    evidenceNote: 'note',
    confidence: 0.9,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  };
}

function assertZeroOverlaps(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  coords: ReadonlyMap<string, NodeCoord>,
  pinnedIds: ReadonlySet<string> = new Set(),
) {
  const boxes = buildNodeBoxes(nodes);
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      if (pinnedIds.has(a.id) && pinnedIds.has(b.id)) continue;
      const pA = coords.get(a.id)!;
      const pB = coords.get(b.id)!;
      const bA = boxes.get(a.id)!;
      const bB = boxes.get(b.id)!;
      assert.equal(
        boxesOverlap(pA.x, pA.y, bA, pB.x, pB.y, bB, 4, 4),
        false,
        `Nodes ${a.id} (${pA.x},${pA.y}) and ${b.id} (${pB.x},${pB.y}) must not overlap`,
      );
    }
  }
}

describe('graphArrange.ts — Deterministic 2-ring nudge, arrange modes, incremental placement & anti-flashback', () => {
  it('1. 2-ring nudge pushes Ring 1 & Ring 2 only, keeps Ring 3+ at strictly 0 displacement, and returns pass-through nodes home', () => {
    const nodes = [
      makeNode('n-drag', '拖拽主体'),
      makeNode('n-r1', '第一圈邻居'),
      makeNode('n-r2', '第二圈邻居'),
      makeNode('n-r3', '第三圈节点'),
      makeNode('n-far', '远处节点'),
    ];
    const boxes = buildNodeBoxes(nodes);
    const snapshot = new Map<string, NodeCoord>([
      ['n-drag', { x: 100, y: 200 }],
      ['n-r1', { x: 260, y: 200 }],
      ['n-r2', { x: 375, y: 200 }],
      ['n-r3', { x: 490, y: 200 }],
      ['n-far', { x: 900, y: 200 }],
    ]);
    const dragState: DragNudgeState = { lastSignX: new Map() };

    // Drag n-drag onto n-r1 (pushing n-r1 right into n-r2, which touches n-r3 if unchecked)
    const frame1 = computeTwoRingNudge({
      draggedId: 'n-drag',
      targetX: 230,
      targetY: 200,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds: new Set(),
      dragState,
    });

    assert.equal(frame1.ring1Ids.has('n-r1'), true, 'n-r1 should be in Ring 1');
    assert.ok(frame1.coords.get('n-r1')!.x > 260, 'n-r1 should be pushed right');
    assert.equal(frame1.ring2Ids.has('n-r2'), true, 'n-r2 should be in Ring 2');
    assert.ok(frame1.coords.get('n-r2')!.x > 375, 'n-r2 should be pushed right by Ring 1');

    // Ring 3+ MUST have strictly 0 displacement
    assert.deepEqual(frame1.coords.get('n-r3'), { x: 490, y: 200 }, 'Ring 3 node must have strictly 0 displacement');
    assert.deepEqual(frame1.coords.get('n-far'), { x: 900, y: 200 }, 'Far node must have strictly 0 displacement');

    // Drag away past n-r1 -> n-r1 and n-r2 must automatically return to exact snapshot positions!
    const frame2 = computeTwoRingNudge({
      draggedId: 'n-drag',
      targetX: 230,
      targetY: 500,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds: new Set(),
      dragState,
    });
    assert.deepEqual(frame2.coords.get('n-r1'), { x: 260, y: 200 }, 'Pass-through Ring 1 node returns home');
    assert.deepEqual(frame2.coords.get('n-r2'), { x: 375, y: 200 }, 'Pass-through Ring 2 node returns home');
  });

  it('2. handles coincident centers deterministically and keeps pinned nodes at strictly 0 displacement (with drop slide-off)', () => {
    const nodes = [
      makeNode('n-drag', 'Node A'),
      makeNode('n-same', 'Node B'),
      makeNode('n-pin', 'Pinned Anchor'),
    ];
    const boxes = buildNodeBoxes(nodes);
    const snapshot = new Map<string, NodeCoord>([
      ['n-drag', { x: 100, y: 100 }],
      ['n-same', { x: 300, y: 300 }],
      ['n-pin', { x: 500, y: 300 }],
    ]);
    const pinnedIds = new Set(['n-pin']);

    // Coincident center with n-same
    const rA = computeTwoRingNudge({
      draggedId: 'n-drag',
      targetX: 300,
      targetY: 300,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds,
    });
    const rB = computeTwoRingNudge({
      draggedId: 'n-drag',
      targetX: 300,
      targetY: 300,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds,
    });
    assert.deepEqual(rA.coords.get('n-same'), rB.coords.get('n-same'), 'Coincident center push must be deterministic');
    assert.equal(
      boxesOverlap(300, 300, boxes.get('n-drag')!, rA.coords.get('n-same')!.x, rA.coords.get('n-same')!.y, boxes.get('n-same')!, 4, 4),
      false,
      'Coincident node must be pushed clear',
    );

    // Drag directly onto pinned node and drop -> pinned node stays strictly at (500, 300), dragged node slides off
    const dropped = resolveDropCoords({
      draggedId: 'n-drag',
      targetX: 500,
      targetY: 300,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds,
    });
    assert.deepEqual(dropped.coords.get('n-pin'), { x: 500, y: 300 }, 'Pinned node must have strictly 0 displacement');
    const finalDrag = dropped.coords.get('n-drag')!;
    assert.equal(
      boxesOverlap(finalDrag.x, finalDrag.y, boxes.get('n-drag')!, 500, 300, boxes.get('n-pin')!, 4, 4),
      false,
      'Dropped node must slide off pinned node to nearest free spot',
    );
  });

  it('3. arrangeByRelation is 100% idempotent, produces zero overlaps, clusters components, and leaves pinned nodes untouched', () => {
    const nodes: CanonicalGraphNode[] = [];
    const edges: DerivedGraphEdge[] = [];
    // Component 1: 18 nodes around a cross-source hub
    for (let i = 0; i < 18; i += 1) {
      nodes.push(makeNode(`c1-${i}`, `核心研究实体_${i}`, i % 3 === 0 ? 'ET-A' : 'ET-B', i % 3 === 0 ? '主体' : '现象', {
        sourceIds: i === 0 ? ['S1', 'S2', 'S3', 'S4'] : ['S1'],
      }));
      if (i > 0) edges.push(makeEdge(`e1-${i}`, 'c1-0', `c1-${i}`, '影响'));
    }
    // Component 2: 8 nodes
    for (let i = 0; i < 8; i += 1) {
      nodes.push(makeNode(`c2-${i}`, `次级子图节点_${i}`, 'ET-C', '机制'));
      if (i > 0) edges.push(makeEdge(`e2-${i}`, `c2-${i - 1}`, `c2-${i}`, '触发'));
    }
    // Isolated: 10 nodes (total 36 > 30)
    for (let i = 0; i < 10; i += 1) {
      nodes.push(makeNode(`iso-${i}`, `孤立实体_${i}`, 'ET-D', '记录'));
    }

    const pinnedCoords = new Map<string, NodeCoord>([['c1-3', { x: 640, y: 420 }]]);
    const metrics = computeGraphNodeMetrics({ nodes, edges });

    const pass1 = arrangeByRelation({ nodes, edges, pinnedCoords, metrics });
    assert.deepEqual(pass1.coords.get('c1-3'), { x: 640, y: 420 }, 'Pinned node stays strictly fixed');
    assert.equal(pass1.pinnedCount, 1);
    assertZeroOverlaps(nodes, pass1.coords, new Set(['c1-3']));

    // Second click with identical graph + pinned nodes MUST produce 0 displacement!
    const pass2 = arrangeByRelation({ nodes, edges, pinnedCoords, currentCoords: pass1.coords, metrics });
    assert.equal(pass2.movedCount, 0, 'Second click on arrangeByRelation must move 0 nodes');
    for (const n of nodes) {
      assert.deepEqual(pass2.coords.get(n.id), pass1.coords.get(n.id), `Idempotent coord for ${n.id}`);
    }
  });

  it('4. arrangeByCategory aligns columns to directed relation flow, splits tall columns, eliminates overlaps, and is 100% idempotent', () => {
    const nodes: CanonicalGraphNode[] = [];
    const edges: DerivedGraphEdge[] = [];
    // 12 actors (triggers auto double-column split since > 8) -> 6 places -> 6 outcomes
    for (let i = 0; i < 12; i += 1) {
      nodes.push(makeNode(`act-${i}`, `行动主体_${i}`, 'ET-ACTOR', '行动主体'));
    }
    for (let i = 0; i < 6; i += 1) {
      nodes.push(makeNode(`plc-${i}`, `空间节点_${i}`, 'ET-PLACE', '空间场所'));
      edges.push(makeEdge(`ea-${i}`, `act-${i}`, `plc-${i}`, '经过'));
      edges.push(makeEdge(`ea2-${i}`, `act-${i + 6}`, `plc-${i}`, '使用'));
    }
    for (let i = 0; i < 6; i += 1) {
      nodes.push(makeNode(`out-${i}`, `治理结果_${i}`, 'ET-OUTCOME', '治理结果'));
      edges.push(makeEdge(`eo-${i}`, `plc-${i}`, `out-${i}`, '导致'));
    }

    const pinnedCoords = new Map<string, NodeCoord>([['plc-2', { x: 450, y: 260 }]]);
    const pass1 = arrangeByCategory({ nodes, edges, pinnedCoords });
    assert.deepEqual(pass1.coords.get('plc-2'), { x: 450, y: 260 }, 'Pinned node stays strictly fixed');
    assertZeroOverlaps(nodes, pass1.coords, new Set(['plc-2']));

    // Verify directed flow ordering: average X of ET-ACTOR < ET-PLACE < ET-OUTCOME
    const avgX = (prefix: string) => {
      const xs = nodes.filter((n) => n.id.startsWith(prefix) && n.id !== 'plc-2').map((n) => pass1.coords.get(n.id)!.x);
      return xs.reduce((a, b) => a + b, 0) / xs.length;
    };
    assert.ok(avgX('act-') < avgX('plc-'), 'Actors column should be left of Places column');
    assert.ok(avgX('plc-') < avgX('out-'), 'Places column should be left of Outcomes column');

    // Verify tall ET-ACTOR column (12 nodes) split into 2 distinct X sub-columns
    const actorXs = new Set(nodes.filter((n) => n.id.startsWith('act-')).map((n) => Math.round(pass1.coords.get(n.id)!.x)));
    assert.ok(actorXs.size >= 2, 'Tall category column (>8 nodes) should auto-split into side-by-side double columns');

    // Idempotency check
    const pass2 = arrangeByCategory({ nodes, edges, pinnedCoords, currentCoords: pass1.coords });
    assert.equal(pass2.movedCount, 0, 'Second click on arrangeByCategory must move 0 nodes');
  });

  it('5. resolveFullGraphCoords preserves >30 user coords unclamped and places newly added nodes incrementally without moving old nodes', () => {
    const existingNodes: CanonicalGraphNode[] = Array.from({ length: 34 }, (_, i) =>
      makeNode(`old-${i}`, `已有实体_${i}`, 'ET-A', '主体', {
        userLayoutX: 120 + (i % 6) * 240,
        userLayoutY: 80 + Math.floor(i / 6) * 140,
      }),
    );
    // Add 2 new nodes: one connected to old-0, one isolated
    const newConn = makeNode('new-conn', '新关联实体', 'ET-B', '设施');
    const newIso = makeNode('new-iso', '新孤立实体', 'ET-C', '记录');
    const allNodes = [...existingNodes, newConn, newIso];
    const edges = [makeEdge('e-new', 'old-0', 'new-conn', '关联')];

    const res = resolveFullGraphCoords(allNodes, edges);
    assert.equal(res.hasUserLayout, true);
    assert.deepEqual(res.newlyPlacedIds.sort(), ['new-conn', 'new-iso']);

    // Every single old node MUST remain at its exact unclamped user coordinate (0 displacement)!
    for (const old of existingNodes) {
      assert.deepEqual(res.coords.get(old.id), { x: old.userLayoutX!, y: old.userLayoutY! }, `Old node ${old.id} must not move`);
    }

    // Connected new node should be placed close to old-0 (120, 80), not overlapping
    const ptConn = res.coords.get('new-conn')!;
    assert.ok(Math.hypot(ptConn.x - 120, ptConn.y - 80) < 350, 'Connected new node should sit near its neighbor');

    // Isolated new node should sit neatly on outer right edge
    const ptIso = res.coords.get('new-iso')!;
    const maxOldX = Math.max(...existingNodes.map((n) => n.userLayoutX!));
    assert.ok(ptIso.x > maxOldX, 'Isolated new node should sit on outer right edge');

    assertZeroOverlaps(allNodes, res.coords);
  });

  it('6. anti-flashback overlay preserves unsaved local coords when concurrent server workspace refresh arrives', () => {
    const overlay = createEmptyGraphLayoutOverlay();
    overlay.projectId = 'proj-alpha';
    overlay.hasPendingSave = true;
    overlay.nodes.set('n-1', { userLayoutX: 777.5, userLayoutY: 333.2, layoutPinned: true });
    overlay.nodes.set('n-2', { userLayoutX: 222, userLayoutY: 111, layoutPinned: false });

    // Server refresh arrives with stale/unset coordinates for n-1 & n-2, PLUS a newly extracted node n-3
    const serverNodes: CanonicalNodeMeta[] = [
      { id: 'n-1', canonicalName: 'Alpha', primaryTypeId: 'ET-1', layoutX: 150, layoutY: 100 },
      { id: 'n-2', canonicalName: 'Beta', primaryTypeId: 'ET-1', layoutX: 300, layoutY: 200, userLayoutX: 180, userLayoutY: 180 },
      { id: 'n-3', canonicalName: 'Gamma', primaryTypeId: 'ET-1', layoutX: 450, layoutY: 200 },
    ];

    const merged = applyLocalGraphLayoutOverlay(serverNodes, overlay, 'proj-alpha')!;
    assert.equal(merged[0]!.userLayoutX, 777.5, 'Pending dragged node must NOT flash back to old server coord');
    assert.equal(merged[0]!.userLayoutY, 333.2);
    assert.equal(merged[0]!.layoutPinned, true);
    assert.equal(merged[1]!.userLayoutX, 222);
    assert.equal(merged[1]!.layoutPinned, false);
    // New node n-3 was not in overlay -> remains unset so incremental placement handles it
    assert.equal(merged[2]!.userLayoutX, undefined);

    // Different project must NOT receive overlay
    const otherProj = applyLocalGraphLayoutOverlay(serverNodes, overlay, 'proj-beta')!;
    assert.equal(otherProj[0]!.userLayoutX, undefined);
  });

  it('7. estimateNodeFootprint shrinks hit-box from overlapping 186x62 to real circle + label bounds', () => {
    const shortBox = estimateNodeFootprint({ name: '东巷' }, 12);
    assert.ok(shortBox.width < 120, `Short label width ${shortBox.width} should be much narrower than 186`);
    assert.ok(shortBox.height <= 60, `Height ${shortBox.height} should tightly fit circle + label`);
  });

  it('8. placeNewNodesIncrementally keeps all existing coords untouched on large 200-node graph within fast budget', () => {
    const existingNodes: CanonicalGraphNode[] = Array.from({ length: 200 }, (_, i) =>
      makeNode(`n-${i}`, `实体_${i}`, `ET-${i % 4}`, `类别${i % 4}`),
    );
    const edges: DerivedGraphEdge[] = Array.from({ length: 199 }, (_, i) =>
      makeEdge(`e-${i}`, `n-${i}`, `n-${i + 1}`, '连接'),
    );
    const t0 = performance.now();
    const arranged = arrangeByRelation({ nodes: existingNodes, edges, pinnedCoords: new Map() });
    const elapsedMs = performance.now() - t0;
    assert.equal(arranged.coords.size, 200);
    assert.ok(elapsedMs < 2000, `200-node arrangeByRelation should complete fast (took ${elapsedMs.toFixed(1)}ms)`);

    // Single drag frame nudge on 200 nodes must be < 16ms (well above 60fps)
    const boxes = buildNodeBoxes(existingNodes);
    const tDrag0 = performance.now();
    const nudge = computeTwoRingNudge({
      draggedId: 'n-0',
      targetX: arranged.coords.get('n-1')!.x,
      targetY: arranged.coords.get('n-1')!.y,
      snapshotCoords: arranged.coords,
      boxes,
      pinnedIds: new Set(),
    });
    const dragFrameMs = performance.now() - tDrag0;
    assert.ok(dragFrameMs < 16, `200-node drag nudge frame took ${dragFrameMs.toFixed(2)}ms (must be < 16ms)`);
    assert.ok(nudge.movedIds.size >= 1);

    // Incremental placement of 3 new nodes
    const extras = [makeNode('n-200', '新增节点A'), makeNode('n-201', '新增节点B'), makeNode('n-202', '新增孤立节点C')];
    const incEdges = [...edges, makeEdge('e-200', 'n-10', 'n-200'), makeEdge('e-201', 'n-20', 'n-201')];
    const placed = placeNewNodesIncrementally({
      nodes: [...existingNodes, ...extras],
      edges: incEdges,
      existingCoords: arranged.coords,
      newNodeIds: ['n-200', 'n-201', 'n-202'],
    });
    for (const old of existingNodes) {
      assert.deepEqual(placed.get(old.id), arranged.coords.get(old.id));
    }
    assert.equal(placed.size, 203);
  });

  it('9. mergeWorkspacePreservingUi does not flash back dragged node positions when a stale server refresh arrives mid-save', () => {
    const base = createInitialStudioState();
    const prev = {
      ...base,
      canonicalNodes: base.canonicalNodes!.map((n) =>
        n.id === 'node-lin' ? { ...n, userLayoutX: 812.5, userLayoutY: 344.5, layoutPinned: true } : n,
      ),
    };
    const overlay = createEmptyGraphLayoutOverlay();
    overlay.projectId = base.projectId!;
    overlay.hasPendingSave = true;
    overlay.nodes.set('node-lin', { userLayoutX: 812.5, userLayoutY: 344.5, layoutPinned: true });

    // Stale server refresh arrives before PATCH /graph/layout completes
    const staleServerRefresh = createInitialStudioState();
    const merged = mergeWorkspacePreservingUi(prev, staleServerRefresh, prev.stage, overlay);
    const mergedLin = merged.canonicalNodes!.find((n) => n.id === 'node-lin')!;
    assert.equal(mergedLin.userLayoutX, 812.5, 'Dragged node X must not flash back during in-flight save');
    assert.equal(mergedLin.userLayoutY, 344.5, 'Dragged node Y must not flash back during in-flight save');
    assert.equal(mergedLin.layoutPinned, true, 'Pinned flag must not flash back during in-flight save');
  });

  it('10. [P0-1] GraphLayoutSyncQueue preserves layoutPinned when pin -> drag happens within debounce window', async () => {
    const sent: PatchGraphLayoutRequest[] = [];
    const queue = new GraphLayoutSyncQueue({
      debounceMs: 40,
      sendPatch: async (_pid, req) => {
        sent.push(req);
      },
    });

    // Pin node-A first
    queue.enqueue('proj-1', {
      entries: [{ nodeId: 'node-A', userLayoutX: 100, userLayoutY: 100, layoutPinned: true }],
    });
    // 10ms later (inside 40ms debounce window), drag node-A without layoutPinned field
    await new Promise((r) => setTimeout(r, 10));
    queue.enqueue('proj-1', {
      entries: [{ nodeId: 'node-A', userLayoutX: 245.5, userLayoutY: 180.2 }],
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.length, 1, 'Pin and drag within debounce window should merge into 1 PATCH');
    const entryA = sent[0]!.nodes!.find((n) => n.nodeId === 'node-A')!;
    assert.equal(entryA.userLayoutX, 245.5);
    assert.equal(entryA.userLayoutY, 180.2);
    assert.equal(entryA.layoutPinned, true, 'layoutPinned MUST be preserved after subsequent coord-only drag');
    queue.clearTimers();
  });

  it('11. [P0-2] GraphLayoutSyncQueue serializes single-flight PATCHes so a slow first write can NEVER overwrite a newer drag', async () => {
    const serverState = new Map<string, { x: number; y: number }>();
    const dispatchLog: Array<{ seq: number; x: number; y: number }> = [];
    let callCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const queue = new GraphLayoutSyncQueue({
      debounceMs: 10,
      sendPatch: async (_pid, req) => {
        const myCall = ++callCount;
        const n = req.nodes![0]!;
        dispatchLog.push({ seq: myCall, x: n.userLayoutX!, y: n.userLayoutY! });
        if (myCall === 1) {
          // Simulate slow network delay on PATCH #1
          await firstGate;
        }
        serverState.set(n.nodeId, { x: n.userLayoutX!, y: n.userLayoutY! });
      },
    });

    // Drag #1 (immediate flush starts in-flight request #1)
    queue.enqueue('proj-1', {
      entries: [{ nodeId: 'node-X', userLayoutX: 660.4, userLayoutY: 528.8 }],
      immediate: true,
    });
    // Wait a tick so call #1 is in flight
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(dispatchLog.length, 1);

    // Drag #2 while call #1 is still in flight
    queue.enqueue('proj-1', {
      entries: [{ nodeId: 'node-X', userLayoutX: 519.2, userLayoutY: 498.0 }],
      immediate: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    // Must STILL only have 1 request in flight (strict single-flight!)
    assert.equal(dispatchLog.length, 1, 'Second PATCH must wait for first in-flight PATCH to settle');

    // Release PATCH #1 -> queue must automatically drain PATCH #2 strictly afterwards
    releaseFirst();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(dispatchLog.length, 2, 'Second PATCH should drain immediately after first completes');
    assert.deepEqual(serverState.get('node-X'), { x: 519.2, y: 498.0 }, 'Server MUST end with newer drag #2 coords');
    queue.clearTimers();
  });

  it('12. [P0-3] GraphLayoutSyncQueue retains all 6 failed nodes after HTTP 503 and bundles them when another node B is moved', async () => {
    const serverState = new Map<string, { x: number; y: number }>();
    const errorHistory: boolean[] = [];
    let attempt = 0;

    const queue = new GraphLayoutSyncQueue({
      debounceMs: 15,
      sendPatch: async (_pid, req) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('HTTP 503 Service Unavailable');
        }
        for (const n of req.nodes ?? []) {
          serverState.set(n.nodeId, { x: n.userLayoutX!, y: n.userLayoutY! });
        }
      },
      onErrorStateChange: (_pid, hasErr) => {
        errorHistory.push(hasErr);
      },
    });

    // Batch A: 6 nodes fail with 503
    const batchA = Array.from({ length: 6 }, (_, i) => ({
      nodeId: `A-${i}`,
      userLayoutX: 100 + i * 20,
      userLayoutY: 200 + i * 10,
    }));
    queue.enqueue('proj-1', { entries: batchA, immediate: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(queue.hasFailed('proj-1'), true);
    assert.equal(queue.getDirtySnapshot('proj-1').dirtyNodeIds.length, 6, 'All 6 failed nodes must remain dirty');
    assert.equal(serverState.size, 0);

    // User moves another node B -> next PATCH must bundle ALL 6 unconfirmed A nodes + B!
    queue.enqueue('proj-1', {
      entries: [{ nodeId: 'B-0', userLayoutX: 777, userLayoutY: 333 }],
      immediate: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(queue.hasFailed('proj-1'), false, 'Error state clears only once all dirty nodes are confirmed');
    assert.equal(queue.getDirtySnapshot('proj-1').dirtyNodeIds.length, 0);
    assert.equal(serverState.size, 7, 'All 6 previously failed nodes + node B must be persisted on server');
    assert.deepEqual(serverState.get('A-0'), { x: 100, y: 200 });
    assert.deepEqual(serverState.get('A-5'), { x: 200, y: 250 });
    assert.deepEqual(serverState.get('B-0'), { x: 777, y: 333 });
    assert.deepEqual(errorHistory, [true, false]);
    queue.clearTimers();
  });

  it('13. [P1-1] 2-ring nudge treats stationary Ring-3+ nodes as rigid obstacles so Ring-2 never overlaps Ring-3 on drop', () => {
    // Reproduces crowded category-column layout where Ring 1 pushes Ring 2 toward stationary Ring 3
    const nodes = [
      makeNode('n-drag', '新街口路口照明设备', 'ET-A', '设施'),
      makeNode('n-r1', '幕府山夜巡工单', 'ET-B', '工单'),
      makeNode('n-r2', '清凉山夜巡工单', 'ET-B', '工单'),
      makeNode('n-r3', '秦淮河夜巡工单', 'ET-B', '工单'),
    ];
    const boxes = buildNodeBoxes(nodes);
    const snapshot = new Map<string, NodeCoord>([
      ['n-drag', { x: 120, y: 120 }],
      ['n-r1', { x: 360, y: 200 }],
      ['n-r2', { x: 360, y: 274 }],
      ['n-r3', { x: 360, y: 348 }],
    ]);

    // Drop n-drag slightly above n-r1 so n-r1 pushes down into n-r2, which would collide with stationary n-r3 if unchecked
    const dropped = resolveDropCoords({
      draggedId: 'n-drag',
      targetX: 360,
      targetY: 185,
      snapshotCoords: snapshot,
      boxes,
      pinnedIds: new Set(),
    });

    // Ring 3 node MUST remain at strictly 0 displacement
    assert.deepEqual(dropped.coords.get('n-r3'), { x: 360, y: 348 }, 'Stationary Ring-3 node must have strictly 0 displacement');

    // NO pair of nodes (especially Ring-2 vs stationary Ring-3) may overlap after drop!
    assertZeroOverlaps(nodes, dropped.coords);
  });

  it('14. [P0 A] Reset -> rapid Undo -> keepalive/flush folds into ONE atomic { resetAll: true, nodes: [...42] } PATCH preserving all coords & pins', async () => {
    const dispatched: Array<{ req: PatchGraphLayoutRequest; keepalive?: boolean }> = [];
    const queue = new GraphLayoutSyncQueue({
      debounceMs: 400,
      clientSessionId: 'sess-p0a',
      sendPatch: async (_pid, req, opts) => {
        dispatched.push({ req, keepalive: opts?.keepalive });
      },
    });

    // Step 1: User clicks "恢复最初排布" (resetAll queued in 400ms debounce window)
    queue.enqueue('proj-42', { resetAll: true, entries: [] });

    // Step 2: 120ms later (<400ms), user clicks "撤销" restoring all 42 nodes + 1 pinned node
    await new Promise((r) => setTimeout(r, 40));
    const undoEntries = Array.from({ length: 42 }, (_, i) => ({
      nodeId: `node-${i}`,
      userLayoutX: 120 + (i % 7) * 140,
      userLayoutY: 90 + Math.floor(i / 7) * 95,
      layoutPinned: i === 5 ? true : null,
    }));
    queue.enqueue('proj-42', { entries: undoEntries });

    // Step 3: User reloads immediately (beforeunload + pagehide trigger flushAll({ keepalive: true }))
    await queue.flushAll({ keepalive: true });
    // Duplicate pagehide burst without new edits must be deduplicated
    await queue.flushAll({ keepalive: true });

    assert.equal(dispatched.length, 1, 'beforeunload + pagehide should send exactly 1 deduplicated atomic keepalive PATCH');
    assert.equal(dispatched[0]!.keepalive, true);
    assert.equal(dispatched[0]!.req.resetAll, true, 'Atomic PATCH must include resetAll: true');
    assert.equal(dispatched[0]!.req.nodes?.length, 42, 'Atomic PATCH must carry all 42 restored undo nodes');
    assert.equal(dispatched[0]!.req.nodes?.find((n) => n.nodeId === 'node-5')?.layoutPinned, true, 'Pinned flag must survive rapid Reset->Undo->Unload');
    assert.equal(dispatched[0]!.req.clientSessionId, 'sess-p0a');
    assert.equal(dispatched[0]!.req.clientSeq, 1);
    queue.clearTimers();
  });

  it('15. [P0 B] keepalive aborts slow in-flight PATCH #1, bumps monotonic clientSeq to #2, and deduplicates repeat unload events', async () => {
    const log: Array<{ seq: number; keepalive: boolean; x: number; aborted: boolean }> = [];
    const errors: boolean[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const queue = new GraphLayoutSyncQueue({
      debounceMs: 20,
      clientSessionId: 'sess-p0b',
      onErrorStateChange: (_pid, hasErr) => errors.push(hasErr),
      sendPatch: async (_pid, req, opts) => {
        const rec = {
          seq: req.clientSeq ?? -1,
          keepalive: Boolean(opts?.keepalive),
          x: req.nodes?.[0]?.userLayoutX ?? -1,
          aborted: false,
        };
        log.push(rec);
        if (!opts?.keepalive) {
          opts?.signal?.addEventListener('abort', () => {
            rec.aborted = true;
          });
          await slowGate;
          if (opts?.signal?.aborted) {
            throw new Error('AbortError');
          }
        }
      },
    });

    // Drag #1 starts slow in-flight PATCH (seq=1)
    queue.enqueue('proj-unload', {
      entries: [{ nodeId: 'n-1', userLayoutX: 590.7, userLayoutY: 564.1 }],
      immediate: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(log.length, 1);
    assert.equal(log[0]!.seq, 1);

    // Drag #2 while seq=1 is in flight, followed immediately by beforeunload + pagehide keepalive
    queue.enqueue('proj-unload', {
      entries: [{ nodeId: 'n-1', userLayoutX: 496.1, userLayoutY: 543.5 }],
    });
    await queue.flushAll({ keepalive: true });
    await queue.flushAll({ keepalive: true }); // pagehide duplicate -> must dedup

    assert.equal(log.length, 2, 'Should emit exactly one keepalive PATCH (seq=2) after in-flight seq=1');
    assert.equal(log[0]!.aborted, true, 'Slow in-flight PATCH #1 must be aborted on keepalive');
    assert.equal(log[1]!.keepalive, true);
    assert.equal(log[1]!.seq, 2, 'Keepalive PATCH must carry strictly higher monotonic clientSeq');
    assert.equal(log[1]!.x, 496.1, 'Keepalive PATCH must carry latest drag #2 coordinate');

    // Settle aborted #1: must NOT raise a false save-error banner
    releaseSlow();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(errors, [], 'Aborted in-flight request during unload must not trigger error state');
    queue.clearTimers();
  });

  it('16. [P1 C] crowded 42-entity category column 1px-step sweep moves Ring-2 smoothly without hundred-pixel jumps, keeps Ring-3+ fixed, and drops overlap-free', () => {
    const types: Array<[string, string]> = [
      ['ET-ACTOR', '行动主体'],
      ['ET-PLACE', '空间场所'],
      ['ET-DEVICE', '基础设施'],
      ['ET-WORKORDER', '夜巡工单'],
    ];
    const names = [
      '新街口路口照明设备', '幕府山夜巡工单', '秦淮河夜巡工单', '清凉山夜巡工单',
      '夫子庙商圈巡检', '玄武湖东岸路段', '紫金山南麓通道', '鼓楼广场照明桩',
      '建邺区河西管网', '雨花台值班站', '栖霞山巡逻队', '江宁东山变电箱',
    ];
    const nodes: CanonicalGraphNode[] = Array.from({ length: 42 }, (_, i) => {
      const [tid, tname] = types[i % 4]!;
      return makeNode(`c42-${i}`, `${names[i % names.length]}${i >= 12 ? i : ''}`, tid, tname);
    });
    const edges: DerivedGraphEdge[] = Array.from({ length: 41 }, (_, i) =>
      makeEdge(`e42-${i}`, `c42-${i}`, `c42-${i + 1}`, '关联'),
    );
    const metrics = computeGraphNodeMetrics({ nodes, edges });
    const boxes = buildNodeBoxes(nodes, metrics);
    const arranged = arrangeByCategory({ nodes, edges, pinnedCoords: new Map(), metrics });

    // Group arranged nodes by column X
    const byCol = new Map<number, Array<{ id: string; x: number; y: number }>>();
    for (const n of nodes) {
      const pt = arranged.coords.get(n.id)!;
      const key = Math.round(pt.x);
      if (!byCol.has(key)) byCol.set(key, []);
      byCol.get(key)!.push({ id: n.id, x: pt.x, y: pt.y });
    }
    const cols = Array.from(byCol.entries()).sort((a, b) => a[0] - b[0]);
    const dragId = cols[0]![1][0]!.id;

    // Test full center-crossing trajectories (-80px through 0 to +80px) at dx = 0, +6, +12, -12 across middle columns
    for (let c = 1; c < cols.length - 1; c += 1) {
      const col = cols[c]![1].sort((a, b) => a.y - b.y);
      if (col.length < 4) continue;
      const targetNode = col[0]!;
      const r2 = col[1]!;
      const r3 = col[2]!;
      const farRow = col[3]!;

      for (const dxOff of [0, 6, 12, -12]) {
        const dragState: DragNudgeState = {
          lastSignX: new Map(),
          lastSignY: new Map(),
          lastAxis: new Map(),
          entryAxis: new Map(),
          prevPos: new Map(),
          exitDir: new Map(),
        };
        let prevCoords = arranged.coords;
        let maxR1Step = 0;
        let maxR2Step = 0;
        let maxAnyStep = 0;

        for (let dy = -80; dy <= 80; dy += 1) {
          const res = computeTwoRingNudge({
            draggedId: dragId,
            targetX: targetNode.x + dxOff,
            targetY: targetNode.y + dy,
            snapshotCoords: arranged.coords,
            boxes,
            pinnedIds: new Set(),
            dragState,
          });
          // Nodes outside Ring-1/Ring-2 (farRow when approaching targetNode) must remain at strictly 0 displacement
          if (dy <= 0) {
            assert.deepEqual(res.coords.get(r3.id), { x: r3.x, y: r3.y }, `Ring-3 ${r3.id} must stay fixed at dx=${dxOff} dy=${dy}`);
          }
          assert.deepEqual(res.coords.get(farRow.id), { x: farRow.x, y: farRow.y }, `Far node ${farRow.id} must stay fixed`);

          if (dy > -80) {
            const s1 = Math.hypot(res.coords.get(targetNode.id)!.x - prevCoords.get(targetNode.id)!.x, res.coords.get(targetNode.id)!.y - prevCoords.get(targetNode.id)!.y);
            const s2 = Math.hypot(res.coords.get(r2.id)!.x - prevCoords.get(r2.id)!.x, res.coords.get(r2.id)!.y - prevCoords.get(r2.id)!.y);
            if (s1 > maxR1Step) maxR1Step = s1;
            if (s2 > maxR2Step) maxR2Step = s2;
            for (const n of nodes) {
              if (n.id === dragId) continue;
              const step = Math.hypot(res.coords.get(n.id)!.x - prevCoords.get(n.id)!.x, res.coords.get(n.id)!.y - prevCoords.get(n.id)!.y);
              if (step > maxAnyStep) maxAnyStep = step;
            }
          }

          // Zero overlap across all 42 nodes on every single frame
          assertZeroOverlaps(nodes, res.coords);
          prevCoords = res.coords;
        }

        assert.ok(maxR1Step <= 25, `Col ${c} dx=${dxOff}: Ring-1 max 1px-step must be <=25px, got ${maxR1Step.toFixed(1)}px`);
        assert.ok(maxR2Step <= 25, `Col ${c} dx=${dxOff}: Ring-2 max 1px-step must be <=25px, got ${maxR2Step.toFixed(1)}px`);
        assert.ok(maxAnyStep <= 25, `Col ${c} dx=${dxOff}: Any node max 1px-step must be <=25px, got ${maxAnyStep.toFixed(1)}px`);

        // Verify drop at multiple points (-10, 0, +11) settles overlap-free
        for (const dropDy of [-10, 0, 11]) {
          const dropped = resolveDropCoords({
            draggedId: dragId,
            targetX: targetNode.x + dxOff,
            targetY: targetNode.y + dropDy,
            snapshotCoords: arranged.coords,
            boxes,
            pinnedIds: new Set(),
            dragState,
          });
          assertZeroOverlaps(nodes, dropped.coords);
        }

        // Dragging away cleanly returns every pass-through node to exact home snapshot
        const away = computeTwoRingNudge({
          draggedId: dragId,
          targetX: targetNode.x + dxOff,
          targetY: targetNode.y - 260,
          snapshotCoords: arranged.coords,
          boxes,
          pinnedIds: new Set(),
          dragState,
        });
        assert.deepEqual(away.coords.get(targetNode.id), { x: targetNode.x, y: targetNode.y }, 'Ring-1 must return home on pass-through');
        assert.deepEqual(away.coords.get(r2.id), { x: r2.x, y: r2.y }, 'Ring-2 must return home on pass-through');
      }
    }

    // Horizontal center-crossing trajectories (-140px through 0 to +140px) at dy = 0, +6, -12
    const hTarget = cols[2]![1].sort((a, b) => a.y - b.y)[1]!;
    for (const dyOff of [0, 6, -12]) {
      const dragState: DragNudgeState = {
        lastSignX: new Map(),
        lastSignY: new Map(),
        lastAxis: new Map(),
        entryAxis: new Map(),
        prevPos: new Map(),
        exitDir: new Map(),
      };
      let prevCoords = arranged.coords;
      let maxAnyStep = 0;
      for (let dx = -140; dx <= 140; dx += 1) {
        const res = computeTwoRingNudge({
          draggedId: dragId,
          targetX: hTarget.x + dx,
          targetY: hTarget.y + dyOff,
          snapshotCoords: arranged.coords,
          boxes,
          pinnedIds: new Set(),
          dragState,
        });
        if (dx > -140) {
          for (const n of nodes) {
            if (n.id === dragId) continue;
            const step = Math.hypot(res.coords.get(n.id)!.x - prevCoords.get(n.id)!.x, res.coords.get(n.id)!.y - prevCoords.get(n.id)!.y);
            if (step > maxAnyStep) maxAnyStep = step;
          }
        }
        assertZeroOverlaps(nodes, res.coords);
        prevCoords = res.coords;
      }
      assert.ok(maxAnyStep <= 25, `Horizontal dy=${dyOff}: max 1px-step must be <=25px, got ${maxAnyStep.toFixed(1)}px`);
    }
  });
});
