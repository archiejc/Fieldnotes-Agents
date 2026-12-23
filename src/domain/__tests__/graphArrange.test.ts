import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStudioState, type CanonicalGraphNode, type CanonicalNodeMeta, type DerivedGraphEdge } from '../workspace';
import { mergeWorkspacePreservingUi } from '../../App';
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
});
