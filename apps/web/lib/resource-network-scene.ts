import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ResourceNetworkLayout } from './resource-network-layout';
import { buildResourceSpace, type SpaceNode } from './resource-network-space';
import { createNetworkLights, createSky } from './resource-network-lights';
import styles from './resource-network-scene.module.css';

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

function readTheme(mount: HTMLElement) {
  const styles = getComputedStyle(mount);
  const color = (name: string) => new THREE.Color(styles.getPropertyValue(name).trim());
  const dark = document.documentElement.dataset.theme === 'dark';
  const nodes = {
    organization: color('--graph-org'),
    person: color('--graph-person'),
    domain: color('--graph-domain'),
  };
  return {
    dark,
    // At theme change the computed background can still be transitioning from the old color.
    background: styles.getPropertyValue('--page').trim(),
    nodes,
    signal: color('--graph-signal'),
    mutedEdge: color('--line'),
    edges: {
      registered: { base: dark ? new THREE.Color('#c78359') : nodes.person, bright: nodes.person },
      domain: { base: dark ? new THREE.Color('#8469bc') : nodes.domain, bright: nodes.domain },
      shared: {
        base: dark ? new THREE.Color('#276282') : nodes.organization,
        bright: nodes.organization,
      },
    },
  };
}

function createGeometry(space: Space) {
  const group = new THREE.Group();
  const sphere = new THREE.SphereGeometry(1, 14, 10);
  const surface = new THREE.MeshStandardMaterial({
    roughness: 0.33,
    metalness: 0.09,
    emissive: '#101822',
  });
  const markers = new THREE.InstancedMesh(sphere, surface, space.nodes.length);
  markers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  group.add(markers);
  const sky = createSky();
  const lights = createNetworkLights(space.nodes.length);
  group.add(sky.points, lights.points);
  const texture = glowTexture();
  const glow = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    opacity: 0.38,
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
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
  });
  const domains = new Map<number, THREE.Group>();
  for (const node of space.nodes) {
    if (node.kind !== 'domain') continue;
    const halo = new THREE.Sprite(glow);
    halo.scale.setScalar(node.radius * 26);
    const orbit = new THREE.LineLoop(ring, rim);
    orbit.scale.setScalar(node.radius * 3);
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
  const edgeColors = new THREE.BufferAttribute(
    new Float32Array(space.edges.length * 8),
    4,
  ).setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('color', edgeColors);
  const wire = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const lines = new THREE.LineSegments(geometry, wire);
  lines.renderOrder = -2;
  group.add(lines);
  const edgeKind = (edge: Edge) =>
    edge.registered
      ? 'registered'
      : edge.a.kind === 'domain' || edge.b.kind === 'domain'
        ? 'domain'
        : 'shared';
  const ink = new THREE.Color(),
    white = new THREE.Color('#ffffff'),
    paper = new THREE.Color(),
    object = new THREE.Object3D();
  function highlight(
    theme: ReturnType<typeof readTheme>,
    focus?: SpaceNode,
    peer?: SpaceNode,
    featured?: Set<SpaceNode>,
  ) {
    const { dark, signal, nodes, edges, mutedEdge } = theme;
    paper.set(theme.background);
    // Additive light disappears against a pale page. Use tinted, translucent
    // halos and trails there, keeping the same geometry and animation clock.
    glow.blending = lights.points.material.blending = dark
      ? THREE.AdditiveBlending
      : THREE.NormalBlending;
    glow.color.copy(nodes.domain);
    glow.opacity = dark ? 0.38 : 0.19;
    rim.color.copy(nodes.domain);
    sky.points.material.opacity = dark ? 0.42 : 0.26;
    for (const node of space.nodes) {
      const active = node === focus || node === peer;
      const spotlight = !focus && featured?.has(node);
      const visible = !focus || active || (!peer && space.neighbors[focus.index]!.has(node.index));
      object.position.set(node.x, node.y, node.z);
      object.scale.setScalar(node.radius * (spotlight ? 1.65 : active ? 1.38 : 1));
      object.updateMatrix();
      markers.setMatrixAt(node.index, object.matrix);
      ink.copy(nodes[node.kind]);
      if (visible) lights.halo(node, spotlight ? signal : ink, !!spotlight || active);
      if (spotlight) ink.copy(signal).lerp(white, dark ? 0.62 : 0.04);
      if (!visible) ink.lerp(paper, 0.96);
      markers.setColorAt(node.index, ink);
      const halo = domains.get(node.index);
      if (halo) halo.visible = visible;
    }
    markers.instanceMatrix.needsUpdate = true;
    markers.computeBoundingSphere();
    if (markers.instanceColor) markers.instanceColor.needsUpdate = true;
    const ambient: Edge[] = [];
    const stride = Math.max(1, Math.ceil(space.edges.length / 84));
    for (const [i, edge] of space.edges.entries()) {
      const incident = edge.a === focus || edge.b === focus;
      const colors = edges[edgeKind(edge)];
      const highlighted = focus
        ? incident && (!peer || edge.a === peer || edge.b === peer)
        : featured?.has(edge.a) && featured.has(edge.b);
      const bright = focus ? colors.bright : signal;
      const color = highlighted ? bright : focus ? mutedEdge : colors.base;
      const opacity = highlighted ? 0.92 : focus ? 0.17 : dark ? 0.3 : 0.21;
      if (highlighted && !focus) lights.route(edge.a, edge.b, signal, true);
      else if (!focus && i % stride === 0) ambient.push(edge);
      edgeColors.setXYZW(i * 2, color.r, color.g, color.b, opacity);
      edgeColors.setXYZW(i * 2 + 1, color.r, color.g, color.b, opacity);
    }
    // Reserve room for the current signal before sampling background activity.
    for (const edge of ambient) lights.route(edge.a, edge.b, edges[edgeKind(edge)].bright, false);
    lights.commit();
    edgeColors.needsUpdate = true;
  }
  return {
    group,
    markers,
    lights,
    highlight,
    count: markers.count,
    edgeCount: coordinates.length / 6,
    dispose() {
      group.removeFromParent();
      sky.dispose();
      lights.dispose();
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
  let theme = readTheme(mount);
  cleanup.push(() => {
    graph._destructor();
    renderer.forceContextLoss();
  });
  // All markers share an instanced mesh, and all edges a single line-segment mesh.
  // The graph retains its full data model and manages the scene and orbit camera.
  graph
    .backgroundColor(theme.background)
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
  controls.autoRotateSpeed = 1.25;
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
  graph.lights([new THREE.AmbientLight('#e4efff', 1.15), keyLight, rimLight]);
  const mesh = createGeometry(space);
  cleanup.push(mesh.dispose);
  mesh.highlight(theme);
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
  const destination = center.clone();
  const offset = new THREE.Vector3();
  const right = new THREE.Vector3(),
    up = new THREE.Vector3(),
    relative = new THREE.Vector3();
  let lastFrame: number | undefined;
  let movingUntil = 0;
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
      const isFeatured = !selected && featured.has(n);
      const textWidth = Math.min(158, estWidth[n.index]! + (isFeatured ? 12 : 0)),
        gap = (isFeatured ? 8 : 3) + Math.max(3, Math.min(p.radius * (isFeatured ? 1.65 : 1), 40));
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
          y + 21 <= height &&
          !occupied.some(
            (b) => x < b.x + b.width + 4 && x + textWidth + 4 > b.x && Math.abs(b.y - y) < 23,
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
      const spotlight = String(isFeatured);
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
    lastFrame = undefined;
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
  const themeObserver = new MutationObserver(() => {
    if (dead) return;
    theme = readTheme(mount);
    graph.backgroundColor(theme.background);
    mesh.highlight(theme, selected, peer, featured);
    wake();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  cleanup.push(() => themeObserver.disconnect());
  let navigating = false;
  function beginNavigation() {
    navigating = true;
    wake();
  }
  function endNavigation() {
    navigating = false;
  }
  // OrbitControls already ticks once per rendered frame. Translating the eye
  // and target together preserves its orientation and the raycaster projection.
  function orbit() {
    // OrbitControls starts a gesture even on a tap. Only a change of view
    // during the gesture should release the camera from the tour.
    if (navigating) overviewCamera = false;
    else if (controls.autoRotate && visible && !dead) {
      const now = performance.now();
      const elapsed = lastFrame === undefined ? 0 : Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      mesh.lights.time.value += elapsed;
      if (overviewCamera && !selected && !motion.matches && now >= movingUntil) {
        const easing = 1 - Math.exp(-elapsed * 1.3);
        offset.subVectors(camera.position, controls.target);
        controls.target.lerp(destination, easing);
        // The narrow axis changes during the orbit. Keep even the outermost
        // nodes inside the viewport on portrait screens when tracking a signal.
        const current = offset.length();
        const minimum = cameraFit(controls.target, offset.normalize(), space.nodes);
        const distance = featured.size ? Math.max(fitDistance * 0.77, minimum * 1.08) : fitDistance;
        offset.multiplyScalar(
          Math.max(minimum * 1.035, THREE.MathUtils.lerp(current, distance, easing)),
        );
        camera.position.copy(controls.target).add(offset);
      }
    }
    changed();
  }
  controls.addEventListener('change', orbit);
  controls.addEventListener('start', beginNavigation);
  controls.addEventListener('end', endNavigation);
  cleanup.push(() => {
    controls.removeEventListener('change', orbit);
    controls.removeEventListener('start', beginNavigation);
    controls.removeEventListener('end', endNavigation);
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
      lastFrame = undefined;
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
    destination.set(0, 0, 0);
    for (const node of featured) destination.add(world[node.index]!);
    if (featured.size) destination.divideScalar(featured.size).lerp(center, 0.64);
    else destination.copy(center);
    mesh.highlight(theme, selected, peer, featured);
    scheduleLabels();
    wake();
  }
  function cameraFit(target: THREE.Vector3, direction: THREE.Vector3, subset: SpaceNode[]) {
    right.crossVectors(camera.up, direction).normalize();
    up.crossVectors(direction, right);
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
    return distance;
  }
  function move(
    target: THREE.Vector3,
    direction: THREE.Vector3,
    distance: number,
    animated: boolean,
  ) {
    wake();
    const duration = animated && !motion.matches ? 320 : 0;
    movingUntil = performance.now() + duration;
    graph.cameraPosition(target.clone().addScaledVector(direction, distance), target, duration);
    changed();
  }
  function fit(animated = true) {
    overviewCamera = true;
    move(center, initialDirection, fitDistance, animated);
  }
  function framePair(a: SpaceNode, b: SpaceNode, direction: THREE.Vector3, animated: boolean) {
    const midpoint = world[a.index]!.clone().lerp(world[b.index]!, 0.5);
    const distance = Math.max(fitDistance * 0.48, cameraFit(midpoint, direction, [a, b]) * 1.18);
    move(midpoint, direction, Math.max(controls.minDistance, distance), animated);
  }
  function resize(w: number, h: number) {
    if (dead || w <= 0 || h <= 0 || (w === width && h === height)) return;
    const heading =
      width && height ? camera.position.clone().sub(controls.target).normalize() : initialDirection;
    width = w;
    height = h;
    graph.width(w).height(h);
    mesh.lights.resize(h, renderer.getPixelRatio());
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Fit the whole orbit, not just the first projection. The 13% padding
    // covers the arcs between the twelve samples.
    fitDistance = 0;
    for (let i = 0; i < 12; i++) {
      const direction = initialDirection.clone().applyAxisAngle(camera.up, (i * Math.PI) / 6);
      fitDistance = Math.max(fitDistance, cameraFit(center, direction, space.nodes) * 1.13);
    }
    if (overviewCamera) move(center, heading, fitDistance, false);
    // A taller fullscreen canvas narrows the horizontal view. Refit both
    // endpoints together so a selected relationship remains readable.
    else if (selected && peer) framePair(selected, peer, heading, false);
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
    mesh.highlight(theme, selected, peer, featured);
    if (selected) {
      overviewCamera = false;
      const direction = camera.position.clone().sub(controls.target).normalize();
      if (peer) framePair(selected, peer, direction, true);
      else
        move(
          world[selected.index]!,
          direction,
          Math.max(controls.minDistance, fitDistance * 0.6),
          true,
        );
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
