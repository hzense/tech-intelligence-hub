import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ResourceNetworkLayout } from './resource-network-layout';
import { buildResourceSpace, type SpaceNode } from './resource-network-space';
import styles from './resource-network-scene.module.css';

const background = '#0a1322';
const palette = { organization: '#59cbe8', person: '#ffbb7a', domain: '#ae99ff' };
const initialDirection = new THREE.Vector3(0.13, 0.14, 1).normalize();
type Space = ReturnType<typeof buildResourceSpace>;
type Edge = Space['edges'][number];
type SceneEvents = {
  onFocus: (id: string) => void;
  onSelectRelation: (source: string, target: string) => void;
  onError: (error: Error) => void;
};
export interface ResourceScene {
  select(focusId?: string, neighborId?: string): void;
  tour(rotate: boolean, ids: readonly string[]): void;
  resize(width: number, height: number): void;
  zoom(factor: number): void;
  fit(): void;
  dispose(): void;
}

function glowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const glow = ctx.createRadialGradient(32, 32, 1, 32, 32, 32);
  glow.addColorStop(0, 'rgba(255,255,255,.82)');
  glow.addColorStop(0.21, 'rgba(255,255,255,.42)');
  glow.addColorStop(0.53, 'rgba(255,255,255,.13)');
  glow.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

function createGeometry(space: Space) {
  const group = new THREE.Group();
  const sphere = new THREE.SphereGeometry(1, 14, 10);
  const surface = new THREE.MeshStandardMaterial({
    roughness: 0.43,
    metalness: 0.09,
    emissive: '#101822',
  });
  const markers = new THREE.InstancedMesh(sphere, surface, space.nodes.length);
  markers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  group.add(markers);
  const texture = glowTexture();
  const glow = new THREE.SpriteMaterial({
    map: texture,
    color: palette.domain,
    transparent: true,
    opacity: 0.65,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const ring = new THREE.BufferGeometry().setFromPoints(
    Array.from(
      { length: 72 },
      (_, i) =>
        new THREE.Vector3(Math.cos((2 * Math.PI * i) / 72), Math.sin((2 * Math.PI * i) / 72), 0),
    ),
  );
  const rim = new THREE.LineBasicMaterial({
    color: '#82729c',
    transparent: true,
    opacity: 0.63,
    depthWrite: false,
  });
  const domains = new Map<number, THREE.Group>();
  for (const node of space.nodes) {
    if (node.kind !== 'domain') continue;
    const halo = new THREE.Sprite(glow);
    halo.scale.setScalar(node.radius * 12);
    const orbit = new THREE.LineLoop(ring, rim);
    orbit.scale.setScalar(node.radius * 2.15);
    orbit.rotation.set(0.85 + (node.index % 7) * 0.14, 0.55, 0.18);
    const decoration = new THREE.Group();
    decoration.position.set(node.x, node.y, node.z);
    decoration.add(halo, orbit);
    group.add(decoration);
    domains.set(node.index, decoration);
  }
  const coordinates = new Float32Array(space.edges.length * 6);
  for (const [i, { a, b }] of space.edges.entries())
    coordinates.set([a.x, a.y, a.z, b.x, b.y, b.z], i * 6);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(coordinates, 3));
  const edgeColors = new THREE.BufferAttribute(new Float32Array(coordinates.length), 3).setUsage(
    THREE.DynamicDrawUsage,
  );
  geometry.setAttribute('color', edgeColors);
  const wire = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
    toneMapped: false,
  });
  const lines = new THREE.LineSegments(geometry, wire);
  lines.renderOrder = -2;
  group.add(lines);
  const edgePalette = {
    registered: { base: new THREE.Color('#a77c5e'), bright: new THREE.Color('#ffbb7a') },
    domain: { base: new THREE.Color('#685584'), bright: new THREE.Color('#bdaaff') },
    shared: { base: new THREE.Color('#31566b'), bright: new THREE.Color('#72d8ed') },
  };
  const mutedEdge = new THREE.Color('#273447');
  const ink = new THREE.Color(),
    white = new THREE.Color('#ffffff'),
    dark = new THREE.Color(background),
    object = new THREE.Object3D();
  function highlight(focus?: SpaceNode, peer?: SpaceNode, featured?: Set<SpaceNode>) {
    for (const node of space.nodes) {
      const active = node === focus || node === peer;
      const spotlight = !focus && featured?.has(node);
      const visible = !focus || active || (!peer && space.neighbors[focus.index]!.has(node.index));
      object.position.set(node.x, node.y, node.z);
      object.scale.setScalar(node.radius * (spotlight ? 1.65 : active ? 1.38 : 1));
      object.updateMatrix();
      markers.setMatrixAt(node.index, object.matrix);
      ink.set(palette[node.kind]);
      if (spotlight) ink.lerp(white, 0.45);
      if (!visible) ink.lerp(dark, 0.8);
      markers.setColorAt(node.index, ink);
      const halo = domains.get(node.index);
      if (halo) halo.visible = visible;
    }
    markers.instanceMatrix.needsUpdate = true;
    markers.computeBoundingSphere();
    if (markers.instanceColor) markers.instanceColor.needsUpdate = true;
    for (const [i, edge] of space.edges.entries()) {
      const incident = edge.a === focus || edge.b === focus;
      const colors = edge.registered
        ? edgePalette.registered
        : edge.a.kind === 'domain' || edge.b.kind === 'domain'
          ? edgePalette.domain
          : edgePalette.shared;
      const highlighted = focus
        ? incident && (!peer || edge.a === peer || edge.b === peer)
        : featured?.has(edge.a) && featured.has(edge.b);
      const color = highlighted ? colors.bright : focus ? mutedEdge : colors.base;
      edgeColors.setXYZ(i * 2, color.r, color.g, color.b);
      edgeColors.setXYZ(i * 2 + 1, color.r, color.g, color.b);
    }
    edgeColors.needsUpdate = true;
    wire.opacity = focus ? 0.82 : 0.45;
  }
  highlight();
  return {
    group,
    markers,
    highlight,
    count: markers.count,
    edgeCount: coordinates.length / 6,
    dispose() {
      group.removeFromParent();
      markers.dispose();
      sphere.dispose();
      surface.dispose();
      texture.dispose();
      glow.dispose();
      ring.dispose();
      rim.dispose();
      geometry.dispose();
      wire.dispose();
    },
  };
}

function mountScene(
  host: HTMLElement,
  layout: ResourceNetworkLayout,
  events: SceneEvents,
  cleanup: (() => void)[],
): ResourceScene {
  const space = buildResourceSpace(layout);
  const mount = document.createElement('div');
  mount.className = styles.container!;
  host.appendChild(mount);
  cleanup.push(() => mount.remove());
  // three-render-objects exposes the last scene on window for debugging. Keep its
  // lifetime scoped to this figure, including when multiple figures are mounted.
  const previous = Object.getOwnPropertyDescriptor(window, 'scene');
  let graph: InstanceType<typeof ForceGraph3D>;
  try {
    graph = new ForceGraph3D(mount, {
      controlType: 'orbit',
      rendererConfig: { alpha: false, antialias: true, powerPreference: 'high-performance' },
    });
  } finally {
    if (previous) Object.defineProperty(window, 'scene', previous);
    else Reflect.deleteProperty(window, 'scene');
  }
  const renderer = graph.renderer();
  cleanup.push(() => {
    graph._destructor();
    renderer.forceContextLoss();
  });
  // All markers share an instanced mesh, and all edges a single line-segment mesh.
  // The graph retains its full data model and manages the scene and orbit camera.
  graph
    .backgroundColor(background)
    .showNavInfo(false)
    .enableNodeDrag(false)
    .numDimensions(3)
    .cooldownTicks(0)
    .warmupTicks(0)
    .nodeVisibility(false)
    .linkVisibility(false)
    .enablePointerInteraction(false)
    .graphData({
      nodes: space.nodes.map((n) => ({
        id: n.id,
        x: n.x,
        y: n.y,
        z: n.z,
        fx: n.x,
        fy: n.y,
        fz: n.z,
      })),
      links: space.edges.map(({ source, target }) => ({ source, target })),
    });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  graph.postProcessingComposer().setPixelRatio(renderer.getPixelRatio());
  const camera = graph.camera() as THREE.PerspectiveCamera;
  camera.fov = 43;
  camera.near = 0.1;
  camera.far = 3500;
  const controls = graph.controls() as OrbitControls;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  // The graph passes elapsed time to OrbitControls on its existing render loop.
  controls.autoRotateSpeed = 0.75;
  controls.enablePan = true;
  controls.dampingFactor = 0.12;
  controls.rotateSpeed = 0.75;
  controls.zoomSpeed = 0.95;
  controls.minDistance = 18;
  controls.maxDistance = 2000;
  const keyLight = new THREE.DirectionalLight('#ffffff', 2.1);
  keyLight.position.set(-80, 110, 150);
  const rimLight = new THREE.DirectionalLight('#96c7ff', 1);
  rimLight.position.set(60, 20, -90);
  graph.lights([new THREE.AmbientLight('#e4efff', 0.68), keyLight, rimLight]);
  const mesh = createGeometry(space);
  cleanup.push(mesh.dispose);
  graph.scene().add(mesh.group);
  const canvas = renderer.domElement;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '三维资源关系图');
  canvas.dataset.nodeCount = String(mesh.count);
  canvas.dataset.edgeCount = String(mesh.edgeCount);
  const overlay = document.createElement('div');
  overlay.className = styles.labels!;
  mount.appendChild(overlay);
  const abort = new AbortController();
  const listener = { signal: abort.signal };
  cleanup.push(() => abort.abort());
  const bounds = new THREE.Box3();
  const world = space.nodes.map((n) => new THREE.Vector3(n.x, n.y, n.z));
  bounds.setFromPoints(world);
  const center = bounds.isEmpty() ? new THREE.Vector3() : bounds.getCenter(new THREE.Vector3());
  let width = 0,
    height = 0,
    fitDistance = 200,
    overviewCamera = true;
  let selected: SpaceNode | undefined, peer: SpaceNode | undefined, hovered: SpaceNode | undefined;
  let tourIds: readonly string[] = [];
  const featured = new Set<SpaceNode>();
  let dead = false,
    visible = true,
    playing = true,
    frame = 0,
    idle = 0,
    dirty = true;
  const points = space.nodes.map(() => ({
    x: 0,
    y: 0,
    z: 0,
    radius: 0,
    eyeX: 0,
    eyeY: 0,
    depth: 0,
  }));
  const projection = new THREE.Vector3();
  const labels = new Map<string, HTMLButtonElement>();
  const estWidth = space.nodes.map((node) =>
    Math.min(
      158,
      [...node.name].reduce((sum, c) => sum + (c.charCodeAt(0) > 255 ? 12 : 7.7), 10),
    ),
  );
  function project() {
    if (!dirty) return;
    camera.updateMatrixWorld(true);
    const focal = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)));
    for (const n of space.nodes) {
      projection.copy(world[n.index]!).applyMatrix4(camera.matrixWorldInverse);
      const p = points[n.index]!;
      p.eyeX = projection.x;
      p.eyeY = projection.y;
      p.depth = -projection.z;
      p.radius = (n.radius * focal) / Math.max(camera.near, p.depth);
      projection.applyMatrix4(camera.projectionMatrix);
      p.x = ((1 + projection.x) * width) / 2;
      p.y = ((1 - projection.y) * height) / 2;
      p.z = projection.z;
    }
    dirty = false;
  }
  function renderLabels() {
    frame = 0;
    if (dead || !visible || !width || !height) return;
    project();
    const priority = [selected, peer, hovered].filter((n) => n !== undefined);
    if (!selected) priority.push(...featured);
    const occupied: { x: number; y: number; width: number }[] = [],
      shown = new Set<string>();
    const overviewLabelCount =
      width < 500 ? 5 : Math.min(14, Math.max(7, Math.floor((width * height) / 43000)));
    const zoomFactor = fitDistance / Math.max(1, camera.position.distanceTo(controls.target));
    const limit = Math.ceil(overviewLabelCount * Math.min(3, Math.max(1, Math.sqrt(zoomFactor))));
    // Rotation runs this every frame. Avoid copying the complete node ranking.
    for (let i = 0; i < priority.length + space.ranked.length; i++) {
      if (shown.size >= limit) break;
      const n = priority[i] ?? space.ranked[i - priority.length]!;
      if (shown.has(n.id)) continue;
      if (
        selected &&
        !priority.includes(n) &&
        (peer || !space.neighbors[selected.index]!.has(n.index))
      )
        continue;
      const p = points[n.index]!;
      if (p.z < -1 || p.z > 1 || p.x < 3 || p.x > width - 3 || p.y < 9 || p.y > height - 9)
        continue;
      const textWidth = estWidth[n.index]!,
        gap = 3 + Math.max(3, Math.min(p.radius, 40));
      const candidates = [
        [p.x + gap, p.y - 9],
        [p.x - gap - textWidth, p.y - 9],
        [p.x - textWidth / 2, p.y - 24],
      ] as const;
      const place = candidates.find(
        ([x, y]) =>
          x >= 2 &&
          x + textWidth <= width - 2 &&
          y >= 0 &&
          y + 18 <= height &&
          !occupied.some(
            (b) => x < b.x + b.width + 4 && x + textWidth + 4 > b.x && Math.abs(b.y - y) < 20,
          ),
      );
      if (!place) continue;
      const [x, y] = place;
      let label = labels.get(n.id);
      if (!label) {
        label = document.createElement('button');
        label.type = 'button';
        label.className = styles.label!;
        label.dataset.resourceNode = n.id;
        label.dataset.kind = n.kind;
        label.textContent = n.name;
        overlay.appendChild(label);
        labels.set(n.id, label);
      }
      label.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
      const pressed = String(n === selected || n === peer);
      if (label.getAttribute('aria-pressed') !== pressed)
        label.setAttribute('aria-pressed', pressed);
      const spotlight = String(!selected && featured.has(n));
      if (label.dataset.spotlight !== spotlight) label.dataset.spotlight = spotlight;
      occupied.push({ x, y, width: textWidth });
      shown.add(n.id);
    }
    for (const [id, label] of labels)
      if (!shown.has(id)) {
        label.remove();
        labels.delete(id);
      }
  }
  function scheduleLabels() {
    if (!frame && !dead && visible) frame = requestAnimationFrame(renderLabels);
  }
  function pause() {
    clearTimeout(idle);
    if (playing) {
      playing = false;
      graph.pauseAnimation();
    }
  }
  function wake() {
    if (dead || !visible) return;
    if (!playing) {
      playing = true;
      graph.resumeAnimation();
    }
    if (!controls.autoRotate) {
      clearTimeout(idle);
      idle = window.setTimeout(pause, 600);
    }
  }
  function changed() {
    dirty = true;
    scheduleLabels();
    wake();
  }
  function manual() {
    overviewCamera = false;
    wake();
  }
  controls.addEventListener('change', changed);
  controls.addEventListener('start', manual);
  cleanup.push(() => {
    controls.removeEventListener('change', changed);
    controls.removeEventListener('start', manual);
  });
  function updateMotion() {
    controls.enableDamping = !motion.matches && !controls.autoRotate;
  }
  motion.addEventListener('change', updateMotion, listener);
  updateMotion();
  function tour(rotate: boolean, ids: readonly string[]) {
    if (dead) return;
    if (controls.autoRotate !== rotate) {
      clearTimeout(idle);
      controls.autoRotate = rotate;
      updateMotion();
      wake();
    }
    if (tourIds === ids) return;
    tourIds = ids;
    featured.clear();
    for (const id of ids) {
      const node = space.byId.get(id);
      if (node) featured.add(node);
    }
    mesh.highlight(selected, peer, featured);
    scheduleLabels();
    wake();
  }
  function cameraFit(target: THREE.Vector3, direction: THREE.Vector3, subset: SpaceNode[]) {
    const right = new THREE.Vector3().crossVectors(camera.up, direction).normalize(),
      up = new THREE.Vector3().crossVectors(direction, right);
    const relative = new THREE.Vector3();
    const tanY = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)),
      tanX = (tanY * Math.max(1, width)) / Math.max(1, height);
    let distance = 38;
    for (const n of subset) {
      relative.copy(world[n.index]!).sub(target);
      distance = Math.max(
        distance,
        relative.dot(direction) +
          Math.max(
            (Math.abs(relative.dot(right)) + n.radius) / tanX,
            (Math.abs(relative.dot(up)) + n.radius) / tanY,
          ),
      );
    }
    return distance * 1.13;
  }
  function move(
    target: THREE.Vector3,
    direction: THREE.Vector3,
    distance: number,
    animated: boolean,
  ) {
    wake();
    graph.cameraPosition(
      target.clone().addScaledVector(direction, distance),
      target,
      animated && !motion.matches ? 320 : 0,
    );
    changed();
  }
  function fit(animated = true) {
    overviewCamera = true;
    move(center, initialDirection, fitDistance, animated);
  }
  function resize(w: number, h: number) {
    if (dead || w <= 0 || h <= 0 || (w === width && h === height)) return;
    const heading =
      overviewCamera && width && height
        ? camera.position.clone().sub(controls.target).normalize()
        : initialDirection;
    width = w;
    height = h;
    graph.width(w).height(h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Fit the whole orbit, not just the first projection. The 13% padding in
    // cameraFit covers the arcs between the twelve samples.
    fitDistance = 0;
    for (let i = 0; i < 12; i++) {
      const direction = initialDirection.clone().applyAxisAngle(camera.up, (i * Math.PI) / 6);
      fitDistance = Math.max(fitDistance, cameraFit(center, direction, space.nodes));
    }
    if (overviewCamera) move(center, heading, fitDistance, false);
    else changed();
  }
  function select(id?: string, otherId?: string) {
    if (dead) return;
    const focus = id ? space.byId.get(id) : undefined,
      other = otherId ? space.byId.get(otherId) : undefined;
    if (focus === selected && other === peer) return;
    selected = focus;
    peer = focus && other && space.neighbors[focus.index]!.has(other.index) ? other : undefined;
    hovered = undefined;
    mesh.highlight(selected, peer, featured);
    if (selected) {
      overviewCamera = false;
      const target = world[selected.index]!.clone(),
        direction = camera.position.clone().sub(controls.target).normalize();
      let distance = fitDistance * 0.6;
      if (peer) {
        target.lerp(world[peer.index]!, 0.5);
        distance = Math.max(distance * 0.8, cameraFit(target, direction, [selected, peer]));
      }
      move(target, direction, Math.max(controls.minDistance, distance), true);
    } else fit();
  }
  function zoom(factor: number) {
    if (dead || !Number.isFinite(factor) || factor <= 0) return;
    overviewCamera = false;
    const vector = camera.position.clone().sub(controls.target);
    const distance = THREE.MathUtils.clamp(
      vector.length() / factor,
      controls.minDistance,
      controls.maxDistance,
    );
    move(controls.target.clone(), vector.normalize(), distance, true);
  }
  function localPoint(e: PointerEvent) {
    const box = canvas.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const hits: THREE.Intersection[] = [];
  function hitNode(x: number, y: number, touch: boolean) {
    // Select the front surface where nodes overlap in perspective. A small screen
    // target still makes distant nodes touchable when the ray passes beside them.
    ndc.set((2 * x) / width - 1, 1 - (2 * y) / height);
    ray.setFromCamera(ndc, camera);
    ray.near = camera.near;
    ray.far = camera.far;
    hits.length = 0;
    const hit = ray.intersectObject(mesh.markers, false, hits)[0];
    if (hit?.instanceId !== undefined) return space.nodes[hit.instanceId];
    let nearest: SpaceNode | undefined,
      gap = Infinity;
    for (const n of space.nodes) {
      const p = points[n.index]!;
      if (p.z < -1 || p.z > 1) continue;
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < gap && d < Math.max(touch ? 7 : 4, p.radius + 2)) {
        nearest = n;
        gap = d;
      }
    }
    return nearest;
  }
  // Clip in camera space before projecting: a segment with an endpoint behind
  // the camera can still cross the viewport, and its uncut projection is reversed.
  function clippedEndpoint(end: (typeof points)[number], other: (typeof points)[number]) {
    const depth = THREE.MathUtils.clamp(end.depth, camera.near, camera.far);
    if (depth === end.depth) return end;
    const t = (depth - end.depth) / (other.depth - end.depth);
    projection
      .set(end.eyeX + t * (other.eyeX - end.eyeX), end.eyeY + t * (other.eyeY - end.eyeY), -depth)
      .applyMatrix4(camera.projectionMatrix);
    return { x: ((1 + projection.x) * width) / 2, y: ((1 - projection.y) * height) / 2 };
  }
  function hitEdge(x: number, y: number, touch: boolean) {
    let nearest: Edge | undefined,
      gap = touch ? 6 : 3.5;
    for (const edge of space.edges) {
      const source = points[edge.a.index]!,
        target = points[edge.b.index]!;
      if (
        Math.max(source.depth, target.depth) < camera.near ||
        Math.min(source.depth, target.depth) > camera.far
      )
        continue;
      const a = clippedEndpoint(source, target),
        b = clippedEndpoint(target, source);
      const dx = b.x - a.x,
        dy = b.y - a.y,
        t = THREE.MathUtils.clamp(
          ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1),
          0,
          1,
        );
      const distance = Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
      if (distance < gap) {
        gap = distance;
        nearest = edge;
      }
    }
    return nearest;
  }
  let press: { id: number; x: number; y: number } | undefined;
  const pressed = new Set<number>();
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      pressed.add(e.pointerId);
      press =
        pressed.size === 1 && e.button === 0
          ? { id: e.pointerId, x: e.clientX, y: e.clientY }
          : undefined;
    },
    listener,
  );
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (pressed.size) {
        if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 4) press = undefined;
        return;
      }
      if (e.pointerType !== 'mouse' || dead) return;
      project();
      const p = localPoint(e),
        next = hitNode(p.x, p.y, false);
      if (next !== hovered) {
        hovered = next;
        canvas.style.cursor = hovered ? 'pointer' : '';
        scheduleLabels();
      }
    },
    listener,
  );
  canvas.addEventListener(
    'pointerleave',
    () => {
      hovered = undefined;
      canvas.style.cursor = '';
      scheduleLabels();
    },
    listener,
  );
  canvas.addEventListener(
    'pointercancel',
    (e) => {
      pressed.delete(e.pointerId);
      press = undefined;
    },
    listener,
  );
  canvas.addEventListener(
    'pointerup',
    (e) => {
      pressed.delete(e.pointerId);
      const click =
        press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) <= 4;
      press = undefined;
      if (!click || dead) return;
      project();
      const p = localPoint(e),
        touch = e.pointerType === 'touch',
        node = hitNode(p.x, p.y, touch);
      if (node) {
        events.onFocus(node.id);
        return;
      }
      const edge = hitEdge(p.x, p.y, touch);
      if (edge) events.onSelectRelation(edge.source, edge.target);
    },
    listener,
  );
  overlay.addEventListener(
    'click',
    (e) => {
      const target = e.target;
      if (target instanceof HTMLButtonElement && target.dataset.resourceNode)
        events.onFocus(target.dataset.resourceNode);
    },
    listener,
  );
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault();
      if (dead) return;
      dead = true;
      pause();
      events.onError(new Error('WebGL context lost'));
    },
    listener,
  );
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry || dead) return;
    visible = entry.isIntersecting;
    if (visible) {
      changed();
    } else pause();
  });
  observer.observe(mount);
  cleanup.push(() => observer.disconnect());
  cleanup.push(() => {
    dead = true;
    cancelAnimationFrame(frame);
    clearTimeout(idle);
  });
  resize(host.clientWidth, host.clientHeight);
  return {
    select,
    tour,
    resize,
    fit,
    zoom,
    dispose() {
      while (cleanup.length) cleanup.pop()!();
    },
  };
}

export function createResourceScene(
  host: HTMLElement,
  layout: ResourceNetworkLayout,
  events: SceneEvents,
): ResourceScene {
  const cleanup: (() => void)[] = [];
  try {
    return mountScene(host, layout, events, cleanup);
  } catch (error) {
    while (cleanup.length) cleanup.pop()!();
    throw error;
  }
}
