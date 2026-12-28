import * as THREE from 'three';

export interface HeroCarRig {
  root: THREE.Group;
  chassisBody: THREE.Group;
  wheels: [THREE.Group, THREE.Group, THREE.Group, THREE.Group]; // FL, FR, RL, RR
  brakeRotors: [THREE.MeshStandardMaterial, THREE.MeshStandardMaterial, THREE.MeshStandardMaterial, THREE.MeshStandardMaterial];
  exhaustTips: [THREE.Object3D, THREE.Object3D];
  headlightSockets: [THREE.Object3D, THREE.Object3D];
  roofPodSockets: THREE.Object3D[];
  taillightMat: THREE.MeshStandardMaterial;
  rubberMaterials: THREE.MeshStandardMaterial[];
  boostGlowMeshes: THREE.Mesh[];
  dispose(): void;
}

/**
 * Procedural Hero Rally Car adhering strictly to the Blender MCP Asset Export Contract
 * (+Y up, +Z forward, -Z rear, 1 unit = 1 meter, wheelbase 2.62 m, track 1.64 m, wheel r=0.34 m).
 * Exposes exact named nodes & PBR material slots so a future Blender rally_car.glb can drop straight in.
 */
export function buildHeroCarMesh(): HeroCarRig {
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const root = new THREE.Group();
  root.name = 'RallyCar_Root';

  const chassisBody = new THREE.Group();
  chassisBody.name = 'Chassis_Body';
  root.add(chassisBody);

  // Shared PBR material slots matching contract
  const clearcoatPaint = track(
    new THREE.MeshPhysicalMaterial({
      name: 'Clearcoat_Paint',
      color: 0xe63946, // Arctic expedition crimson-red hero livery
      roughness: 0.24,
      metalness: 0.35,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
    }),
  );
  const accentWhite = track(
    new THREE.MeshPhysicalMaterial({
      name: 'Clearcoat_Stripe',
      color: 0xf1f5f9,
      roughness: 0.26,
      metalness: 0.15,
      clearcoat: 0.9,
      clearcoatRoughness: 0.1,
    }),
  );
  const carbonTrim = track(
    new THREE.MeshStandardMaterial({
      name: 'Carbon_Trim',
      color: 0x1e242e,
      roughness: 0.42,
      metalness: 0.35,
    }),
  );
  const mattePlastic = track(
    new THREE.MeshStandardMaterial({
      name: 'Matte_Plastic',
      color: 0x14181f,
      roughness: 0.85,
      metalness: 0.05,
    }),
  );
  const metalAlloy = track(
    new THREE.MeshStandardMaterial({
      name: 'Metal_Alloy',
      color: 0x94a3b8,
      roughness: 0.3,
      metalness: 0.85,
    }),
  );
  const glassMat = track(
    new THREE.MeshPhysicalMaterial({
      name: 'Glass_Windshield',
      color: 0x0f1f2e,
      roughness: 0.08,
      metalness: 0.15,
      transparent: true,
      opacity: 0.72,
      clearcoat: 1.0,
    }),
  );
  const headlightMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Headlight_Lens',
      color: 0xfff8e7,
      emissive: 0xffe8b0,
      emissiveIntensity: 1.4,
      roughness: 0.15,
    }),
  );
  const taillightMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Taillight_Emissive',
      color: 0x991b1b,
      emissive: 0xff2200,
      emissiveIntensity: 0.8,
      roughness: 0.25,
    }),
  );
  const towHookMat = track(
    new THREE.MeshStandardMaterial({
      color: 0xfacc15,
      roughness: 0.45,
      metalness: 0.3,
    }),
  );
  const titaniumMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x7c8ea6,
      roughness: 0.25,
      metalness: 0.92,
    }),
  );
  const tireMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Matte_Rubber',
      color: 0x16191e,
      roughness: 0.92,
      metalness: 0.02,
    }),
  );
  const coiloverMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x38d9ff,
      roughness: 0.35,
      metalness: 0.65,
    }),
  );
  const boostCoreMat = track(
    new THREE.MeshBasicMaterial({
      color: 0x38d9ff,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  // Dimensions match Jolt hull: 4.35 m (L) x 1.88 m (W) x 1.28 m (H)
  // Lower sculpted body shell
  const lowerBodyGeo = track(new THREE.BoxGeometry(1.86, 0.56, 4.32));
  const lowerBody = new THREE.Mesh(lowerBodyGeo, clearcoatPaint);
  lowerBody.position.set(0, 0.02, 0);
  chassisBody.add(lowerBody);

  // Front hood taper & scoop
  const hoodGeo = track(new THREE.BoxGeometry(1.74, 0.14, 1.42));
  const hood = new THREE.Mesh(hoodGeo, accentWhite);
  hood.position.set(0, 0.31, 1.32);
  hood.rotation.x = 0.06;
  chassisBody.add(hood);

  const scoopGeo = track(new THREE.BoxGeometry(0.56, 0.08, 0.48));
  const scoop = new THREE.Mesh(scoopGeo, carbonTrim);
  scoop.position.set(0, 0.4, 1.15);
  chassisBody.add(scoop);

  // Wide rally fender flares (4 corners)
  const flareGeo = track(new THREE.BoxGeometry(0.18, 0.36, 0.92));
  const flarePositions: Array<[number, number, number]> = [
    [0.92, -0.02, 1.31],
    [-0.92, -0.02, 1.31],
    [0.92, -0.02, -1.31],
    [-0.92, -0.02, -1.31],
  ];
  for (const [x, y, z] of flarePositions) {
    const flare = new THREE.Mesh(flareGeo, mattePlastic);
    flare.position.set(x, y, z);
    chassisBody.add(flare);
  }

  // Side skirts & livery stripe
  const skirtGeo = track(new THREE.BoxGeometry(1.94, 0.12, 1.65));
  const skirt = new THREE.Mesh(skirtGeo, carbonTrim);
  skirt.position.set(0, -0.22, 0);
  chassisBody.add(skirt);

  const stripeGeo = track(new THREE.BoxGeometry(1.88, 0.12, 2.2));
  const stripe = new THREE.Mesh(stripeGeo, accentWhite);
  stripe.position.set(0, 0.12, -0.1);
  chassisBody.add(stripe);

  // Cabin greenhouse
  const cabinGeo = track(new THREE.BoxGeometry(1.52, 0.48, 1.98));
  const cabin = new THREE.Mesh(cabinGeo, glassMat);
  cabin.position.set(0, 0.54, -0.18);
  chassisBody.add(cabin);

  // Roof cap + roof air vent
  const roofGeo = track(new THREE.BoxGeometry(1.48, 0.08, 1.65));
  const roof = new THREE.Mesh(roofGeo, clearcoatPaint);
  roof.position.set(0, 0.78, -0.2);
  chassisBody.add(roof);

  const roofVentGeo = track(new THREE.BoxGeometry(0.32, 0.08, 0.28));
  const roofVent = new THREE.Mesh(roofVentGeo, accentWhite);
  roofVent.position.set(0, 0.84, 0.22);
  chassisBody.add(roofVent);

  // Exposed interior tubular roll cage (visible through glass)
  const cageBarGeo = track(new THREE.CylinderGeometry(0.028, 0.028, 1.38, 6));
  const cageMain = new THREE.Mesh(cageBarGeo, towHookMat);
  cageMain.rotation.z = Math.PI / 2;
  cageMain.position.set(0, 0.68, -0.35);
  chassisBody.add(cageMain);

  const diagGeo = track(new THREE.CylinderGeometry(0.024, 0.024, 1.05, 6));
  const diagL = new THREE.Mesh(diagGeo, towHookMat);
  diagL.position.set(0.32, 0.52, -0.78);
  diagL.rotation.z = 0.65;
  diagL.rotation.x = 0.45;
  const diagR = new THREE.Mesh(diagGeo, towHookMat);
  diagR.position.set(-0.32, 0.52, -0.78);
  diagR.rotation.z = -0.65;
  diagR.rotation.x = 0.45;
  chassisBody.add(diagL, diagR);

  // Front splitter + exposed intercooler & piping
  const splitterGeo = track(new THREE.BoxGeometry(1.94, 0.07, 0.34));
  const splitter = new THREE.Mesh(splitterGeo, carbonTrim);
  splitter.position.set(0, -0.24, 2.16);
  chassisBody.add(splitter);

  const intercoolerGeo = track(new THREE.BoxGeometry(0.86, 0.22, 0.14));
  const intercooler = new THREE.Mesh(intercoolerGeo, metalAlloy);
  intercooler.position.set(0, -0.06, 2.12);
  chassisBody.add(intercooler);

  const pipeGeo = track(new THREE.CylinderGeometry(0.04, 0.04, 0.28, 6));
  pipeGeo.rotateZ(Math.PI / 2);
  const pipeL = new THREE.Mesh(pipeGeo, coiloverMat);
  pipeL.position.set(0.46, -0.06, 2.13);
  const pipeR = new THREE.Mesh(pipeGeo, coiloverMat);
  pipeR.position.set(-0.46, -0.06, 2.13);
  chassisBody.add(pipeL, pipeR);

  // Rear diffuser + twin-plane rally wing
  const diffuserGeo = track(new THREE.BoxGeometry(1.52, 0.16, 0.24));
  const diffuser = new THREE.Mesh(diffuserGeo, carbonTrim);
  diffuser.position.set(0, -0.2, -2.12);
  chassisBody.add(diffuser);

  const wingPylonGeo = track(new THREE.BoxGeometry(0.07, 0.46, 0.28));
  const pylonL = new THREE.Mesh(wingPylonGeo, carbonTrim);
  pylonL.position.set(0.56, 0.52, -1.96);
  const pylonR = new THREE.Mesh(wingPylonGeo, carbonTrim);
  pylonR.position.set(-0.56, 0.52, -1.96);
  const wingBladeGeo = track(new THREE.BoxGeometry(1.86, 0.06, 0.34));
  const wingBlade = new THREE.Mesh(wingBladeGeo, clearcoatPaint);
  wingBlade.position.set(0, 0.76, -1.99);
  wingBlade.rotation.x = 0.18;
  const endplateGeo = track(new THREE.BoxGeometry(0.05, 0.28, 0.42));
  const endL = new THREE.Mesh(endplateGeo, carbonTrim);
  endL.position.set(0.93, 0.72, -1.99);
  const endR = new THREE.Mesh(endplateGeo, carbonTrim);
  endR.position.set(-0.93, 0.72, -1.99);
  chassisBody.add(pylonL, pylonR, wingBlade, endL, endR);

  // Front & rear tow hooks
  const hookGeo = track(new THREE.TorusGeometry(0.06, 0.018, 6, 12));
  const frontHook = new THREE.Mesh(hookGeo, towHookMat);
  frontHook.position.set(-0.48, -0.14, 2.24);
  frontHook.rotation.x = Math.PI / 2;
  const rearHook = new THREE.Mesh(hookGeo, towHookMat);
  rearHook.position.set(0.42, -0.14, -2.23);
  rearHook.rotation.x = Math.PI / 2;
  chassisBody.add(frontHook, rearHook);

  // Flexible rear mudflaps (signature rally silhouette)
  const flapGeo = track(new THREE.BoxGeometry(0.32, 0.34, 0.03));
  const flapPositions: Array<[number, number, number]> = [
    [0.82, -0.22, 0.9],
    [-0.82, -0.22, 0.9],
    [0.82, -0.22, -1.72],
    [-0.82, -0.22, -1.72],
  ];
  for (const [x, y, z] of flapPositions) {
    const flap = new THREE.Mesh(flapGeo, clearcoatPaint);
    flap.position.set(x, y, z);
    chassisBody.add(flap);
  }

  // Headlights & Taillights
  const hlGeo = track(new THREE.BoxGeometry(0.36, 0.14, 0.08));
  const hlL = new THREE.Mesh(hlGeo, headlightMat);
  hlL.position.set(0.62, 0.14, 2.15);
  const hlR = new THREE.Mesh(hlGeo, headlightMat);
  hlR.position.set(-0.62, 0.14, 2.15);
  chassisBody.add(hlL, hlR);

  const tlGeo = track(new THREE.BoxGeometry(0.46, 0.12, 0.08));
  const tlL = new THREE.Mesh(tlGeo, taillightMat);
  tlL.position.set(0.6, 0.16, -2.15);
  const tlR = new THREE.Mesh(tlGeo, taillightMat);
  tlR.position.set(-0.6, 0.16, -2.15);
  chassisBody.add(tlL, tlR);

  // Roof quad-LED rally lightpod
  const podBarGeo = track(new THREE.BoxGeometry(1.06, 0.11, 0.2));
  const podBar = new THREE.Mesh(podBarGeo, carbonTrim);
  podBar.position.set(0, 0.87, 0.56);
  chassisBody.add(podBar);

  const roofPodSockets: THREE.Object3D[] = [];
  const podLampGeo = track(new THREE.CylinderGeometry(0.055, 0.055, 0.06, 10));
  podLampGeo.rotateX(Math.PI / 2);
  for (let i = 0; i < 4; i++) {
    const px = -0.36 + i * 0.24;
    const lamp = new THREE.Mesh(podLampGeo, headlightMat);
    lamp.position.set(px, 0.87, 0.67);
    chassisBody.add(lamp);

    const sock = new THREE.Object3D();
    sock.name = `RoofPod_Socket_${i}`;
    sock.position.set(px, 0.87, 0.7);
    chassisBody.add(sock);
    roofPodSockets.push(sock);
  }

  // Anchor empties for headlights
  const hlSockL = new THREE.Object3D();
  hlSockL.name = 'Headlight_Socket_L';
  hlSockL.position.set(0.62, 0.14, 2.2);
  const hlSockR = new THREE.Object3D();
  hlSockR.name = 'Headlight_Socket_R';
  hlSockR.position.set(-0.62, 0.14, 2.2);
  chassisBody.add(hlSockL, hlSockR);

  // Twin titanium exhaust tips + anchor sockets + Phase 1 boost glow preview cones
  const tipGeo = track(new THREE.CylinderGeometry(0.062, 0.068, 0.26, 10));
  tipGeo.rotateX(Math.PI / 2);
  const tipL = new THREE.Mesh(tipGeo, titaniumMat);
  tipL.position.set(0.32, -0.18, -2.2);
  const tipR = new THREE.Mesh(tipGeo, titaniumMat);
  tipR.position.set(-0.32, -0.18, -2.2);
  chassisBody.add(tipL, tipR);

  const exSockL = new THREE.Object3D();
  exSockL.name = 'Exhaust_Tip_L';
  exSockL.position.set(0.32, -0.18, -2.33);
  const exSockR = new THREE.Object3D();
  exSockR.name = 'Exhaust_Tip_R';
  exSockR.position.set(-0.32, -0.18, -2.33);
  chassisBody.add(exSockL, exSockR);

  const flameGeo = track(new THREE.ConeGeometry(0.09, 0.75, 8));
  flameGeo.rotateX(-Math.PI / 2);
  const flameL = new THREE.Mesh(flameGeo, boostCoreMat);
  flameL.position.set(0, 0, -0.35);
  exSockL.add(flameL);
  const flameR = new THREE.Mesh(flameGeo, boostCoreMat);
  flameR.position.set(0, 0, -0.35);
  exSockR.add(flameR);

  // Visible suspension wishbones / coilovers inside wheel arches
  const armGeo = track(new THREE.BoxGeometry(0.45, 0.04, 0.06));
  const springGeo = track(new THREE.CylinderGeometry(0.04, 0.04, 0.34, 8));
  const strutCoords: Array<[number, number]> = [
    [0.62, 1.31],
    [-0.62, 1.31],
    [0.62, -1.31],
    [-0.62, -1.31],
  ];
  for (const [sx, sz] of strutCoords) {
    const arm = new THREE.Mesh(armGeo, carbonTrim);
    arm.position.set(sx, -0.24, sz);
    const spring = new THREE.Mesh(springGeo, coiloverMat);
    spring.position.set(sx, -0.02, sz);
    chassisBody.add(arm, spring);
  }

  // 4 Articulated Wheels (FL, FR, RL, RR) with dedicated BrakeRotor material slots
  const tireGeo = track(new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18));
  tireGeo.rotateZ(Math.PI / 2);
  const rimGeo = track(new THREE.CylinderGeometry(0.21, 0.21, 0.25, 10));
  rimGeo.rotateZ(Math.PI / 2);
  const spokeGeo = track(new THREE.BoxGeometry(0.26, 0.36, 0.045));
  const rotorGeo = track(new THREE.CylinderGeometry(0.16, 0.16, 0.04, 12));
  rotorGeo.rotateZ(Math.PI / 2);

  const wheelNames = ['Wheel_FL', 'Wheel_FR', 'Wheel_RL', 'Wheel_RR'] as const;
  const wheels: THREE.Group[] = [];
  const brakeRotors: THREE.MeshStandardMaterial[] = [];

  for (let i = 0; i < 4; i++) {
    const wg = new THREE.Group();
    wg.name = wheelNames[i];

    const tire = new THREE.Mesh(tireGeo, tireMat);
    const rim = new THREE.Mesh(rimGeo, metalAlloy);
    const spokeA = new THREE.Mesh(spokeGeo, accentWhite);
    const spokeB = new THREE.Mesh(spokeGeo, accentWhite);
    spokeB.rotation.x = Math.PI / 3;
    const spokeC = new THREE.Mesh(spokeGeo, accentWhite);
    spokeC.rotation.x = (2 * Math.PI) / 3;

    const rotorMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Brake_Rotor',
        color: 0x52525b,
        emissive: 0xff3b00,
        emissiveIntensity: 0.0,
        roughness: 0.35,
        metalness: 0.85,
      }),
    );
    const rotor = new THREE.Mesh(rotorGeo, rotorMat);
    rotor.position.x = i % 2 === 0 ? -0.06 : 0.06;

    wg.add(tire, rim, spokeA, spokeB, spokeC, rotor);
    root.add(wg);
    wheels.push(wg);
    brakeRotors.push(rotorMat);
  }

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj !== flameL && obj !== flameR) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });

  return {
    root,
    chassisBody,
    wheels: wheels as [THREE.Group, THREE.Group, THREE.Group, THREE.Group],
    brakeRotors: brakeRotors as [
      THREE.MeshStandardMaterial,
      THREE.MeshStandardMaterial,
      THREE.MeshStandardMaterial,
      THREE.MeshStandardMaterial,
    ],
    exhaustTips: [exSockL, exSockR],
    headlightSockets: [hlSockL, hlSockR],
    roofPodSockets,
    taillightMat,
    rubberMaterials: [tireMat, mattePlastic],
    boostGlowMeshes: [flameL, flameR],
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}
