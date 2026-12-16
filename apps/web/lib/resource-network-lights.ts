import * as THREE from 'three';
import type { SpaceNode } from './resource-network-space';

// A single draw call for halos and moving light trails. Keep the trail budget
// independent of graph density. No extra graph nodes or pick targets are added.
const maxRoutes = 128;
const trailLength = 9;

export function createNetworkLights(nodeCount: number) {
  const count = nodeCount + maxRoutes * trailLength;
  const geometry = new THREE.BufferGeometry();
  function buffer(name: string, size = 3) {
    const attribute = new THREE.BufferAttribute(new Float32Array(count * size), size);
    attribute.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, attribute);
    return attribute;
  }
  const position = buffer('position');
  const end = buffer('destination');
  const tint = buffer('color', 4);
  // Pack (radius, ring flag, phase) for halos and (-gain, tail offset, phase) for trails.
  const style = buffer('style');
  const time = { value: 0 };
  const resolution = { value: new THREE.Vector2() };
  const material = new THREE.ShaderMaterial({
    uniforms: { uSignalTime: time, uResolution: resolution },
    vertexColors: true,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
      uniform float uSignalTime;
      uniform vec2 uResolution;
      attribute vec3 destination;
      attribute vec3 style;
      varying vec4 vTint;
      varying float vRing;
      varying float vPhase;
      void main() {
        vec3 p = position;
        vRing = 0.0;
        vPhase = fract(uSignalTime * 0.46 + style.z);
        vTint = color;
        float size;
        if (style.x < 0.0) {
          // Follow an actual relationship back and forth, without implying direction.
          float tail = style.y;
          float phase = style.z * 6.283185 + uSignalTime * (1.05 + style.z) - tail * 0.44;
          p = mix(position, destination, 0.5 + 0.49 * sin(phase));
          float gain = -style.x;
          size = (5.0 + 8.0 * gain) * (1.0 - 0.6 * tail);
          vTint.a *= gain * (1.0 - tail) * (1.0 - tail);
        } else {
          vec4 view = modelViewMatrix * vec4(p, 1.0);
          float r = style.x * projectionMatrix[1][1] * uResolution.y / max(0.1, -view.z);
          vRing = style.y;
          size = clamp(r * (vRing > 0.0 ? 13.0 : 9.0), 9.0, 110.0);
        }
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        gl_PointSize = size * uResolution.x;
      }
    `,
    fragmentShader: `
      varying vec4 vTint;
      varying float vRing;
      varying float vPhase;
      void main() {
        vec2 uv = gl_PointCoord * 2.0 - 1.0;
        float d = length(uv);
        float glow = exp(-d * 4.8) * (1.0 - smoothstep(0.7, 1.0, d));
        float energy = glow;
        if (vRing > 0.0) {
          float width = max(fwidth(d), 0.008);
          float orbit = abs(d - 0.38);
          float wave = abs(d - (0.39 + vPhase * 0.58));
          energy += 0.48 * (1.0 - smoothstep(0.0, width * 1.25, orbit));
          energy += 0.67 * (1.0 - vPhase) * (1.0 - smoothstep(0.0, width * 1.3, wave));
          energy += 0.48 * exp(-abs(uv.y) * 65.0 - abs(uv.x) * 3.8);
        }
        gl_FragColor = vec4(vTint.rgb, min(1.0, vTint.a * energy));
        #include <colorspace_fragment>
      }
    `,
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  points.renderOrder = 1;
  let cursor = 0;
  function add(a: SpaceNode, b: SpaceNode, color: THREE.Color, intensity: number) {
    position.setXYZ(cursor, a.x, a.y, a.z);
    end.setXYZ(cursor, b.x, b.y, b.z);
    tint.setXYZW(cursor, color.r, color.g, color.b, intensity);
    cursor++;
  }
  return {
    points,
    time,
    resize(height: number, pixelRatio: number) {
      resolution.value.set(pixelRatio, height / 2);
    },
    halo(node: SpaceNode, color: THREE.Color, emphasis: boolean) {
      const domain = node.kind === 'domain';
      style.setXYZ(
        cursor,
        node.radius * (emphasis ? 1.38 : 1),
        emphasis ? 1 : 0,
        (node.index * 0.618) % 1,
      );
      add(node, node, color, emphasis ? 1.35 : domain ? 0.78 : 0.45);
    },
    route(a: SpaceNode, b: SpaceNode, color: THREE.Color, emphasis: boolean) {
      if (cursor + trailLength > count) return;
      const phase = ((a.index + 1) * 0.618 + b.index * 0.41421) % 1;
      for (let i = 0; i < trailLength; i++) {
        style.setXYZ(cursor, emphasis ? -1.65 : -0.64, i / trailLength, phase);
        add(a, b, color, 1);
      }
    },
    commit() {
      geometry.setDrawRange(0, cursor);
      for (const attr of [position, end, tint, style]) attr.needsUpdate = true;
      cursor = 0;
    },
    dispose() {
      material.dispose();
      geometry.dispose();
    },
  };
}

/** A sparse distant sky for parallax. Keep the stars much fainter than the smallest resource. */
export function createSky() {
  const stars = new Float32Array(4800 * 3);
  const position = new THREE.Vector3();
  for (let i = 0; i < stars.length; i += 3) {
    const latitude = Math.acos(2 * ((i * 0.41421356) % 1) - 1);
    position.setFromSphericalCoords(1550, latitude, i * 2.39996).toArray(stars, i);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(stars, 3));
  const material = new THREE.PointsMaterial({
    color: '#91b5ea',
    size: 1.2,
    sizeAttenuation: false,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  });
  const points = new THREE.Points(geometry, material);
  points.renderOrder = -3;
  return {
    points,
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
