/* ========== Utility: binary helpers ========== */
function readAsArrayBuffer(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onerror = () => rej(r.error);
    r.onload = () => res(r.result);
    r.readAsArrayBuffer(file);
  });
}
function readAsText(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onerror = () => rej(r.error);
    r.onload = () => res(r.result);
    r.readAsText(file);
  });
}

/* ========== Geometry parsing ========== */
/** Parse STL (binary or ASCII). Returns array of triangles [[x,y,z],...] */
async function parseSTL(file) {
  const buf = await readAsArrayBuffer(file);
  const dv = new DataView(buf);
  // Peek header to guess ASCII vs binary
  let asciiLikely = false;
  if (buf.byteLength >= 5) {
    try {
      const head5 = new TextDecoder('ascii').decode(new Uint8Array(buf, 0, 5));
      if (/^solid/i.test(head5)) {
        const headProbe = new TextDecoder('ascii').decode(new Uint8Array(buf, 0, Math.min(1024, buf.byteLength)));
        asciiLikely = /\bfacet\s+normal\b/i.test(headProbe);
      }
    } catch {}
  }
  if (!asciiLikely && buf.byteLength >= 84) {
    // Prefer binary when size permits; clamp triangle count to not overrun
    const nTriHeader = dv.getUint32(80, true);
    const capacity = Math.floor((buf.byteLength - 84) / 50);
    const nTri = Math.max(0, Math.min(nTriHeader, capacity));
    if (nTri > 0) {
      let off = 84;
      const tris = new Array(nTri);
      for (let i=0;i<nTri;i++) {
        off += 12; // skip normal
        const v0 = [dv.getFloat32(off, true), dv.getFloat32(off+4, true), dv.getFloat32(off+8, true)]; off += 12;
        const v1 = [dv.getFloat32(off, true), dv.getFloat32(off+4, true), dv.getFloat32(off+8, true)]; off += 12;
        const v2 = [dv.getFloat32(off, true), dv.getFloat32(off+4, true), dv.getFloat32(off+8, true)]; off += 12;
        off += 2; // attr
        tris[i] = [v0, v1, v2];
      }
      return { type: 'stl', tris };
    }
  }
  // ASCII parse
  const text = new TextDecoder('utf-8').decode(new Uint8Array(buf));
  const lines = text.split(/\r?\n/);
  const tris = [];
  let verts = [];
  for (const ln of lines) {
    const s = ln.trim().toLowerCase();
    if (s.startsWith('vertex')) {
      const parts = ln.trim().split(/\s+/);
      if (parts.length >= 4) {
        verts.push([+parts[1], +parts[2], +parts[3]]);
        if (verts.length === 3) { tris.push([verts[0],verts[1],verts[2]]); verts = []; }
      }
    }
  }
  return { type: 'stl', tris };
}

/** Parse PLY (ASCII). Returns triangles with per-vertex color: [[x,y,z,r,g,b],…] */
async function parsePLY(file) {
  const text = await readAsText(file);
  const lines = text.split(/\r?\n/);
  if (!/^ply/i.test(lines[0])) throw new Error("Not a PLY file.");
  let i=1, nv=null, nf=null, props=[];
  for (; i<lines.length; i++) {
    const s = lines[i].trim().toLowerCase();
    if (s.startsWith('element vertex')) nv = +s.split(/\s+/).pop();
    else if (s.startsWith('element face')) nf = +s.split(/\s+/).pop();
    else if (s.startsWith('property')) props.push(lines[i].trim().split(/\s+/).pop().toLowerCase());
    else if (s.startsWith('end_header')) { i++; break; }
  }
  if (nv==null || nf==null) throw new Error("PLY missing vertex/face counts.");
  const verts = new Array(nv);
  for (let k=0;k<nv;k++,i++){
    const p = lines[i].trim().split(/\s+/);
    const d = Object.fromEntries(props.map((name,idx)=>[name,p[idx]]));
    const x=+d.x, y=+d.y, z=+d.z;
    const r=+(d.red ?? d.r ?? 255), g=+(d.green ?? d.g ?? 255), b=+(d.blue ?? d.b ?? 255);
    verts[k] = [x,y,z,r|0,g|0,b|0];
  }
  const tris = [];
  for (let f=0; f<nf; f++,i++){
    const p = lines[i].trim().split(/\s+/).map(Number);
    const n = p[0], idx = p.slice(1);
    if (n === 3) {
      const [a,b,c] = idx; tris.push([verts[a],verts[b],verts[c]]);
    } else if (n > 3) {
      for (let k=1;k<n-1;k++) {
        const a=idx[0], b=idx[k], c=idx[k+1]; tris.push([verts[a],verts[b],verts[c]]);
      }
    }
  }
  return { type: 'ply', tris };
}

/** Parse GLB (glTF 2.0 binary). Returns triangles; includes per-vertex color when available. */
async function parseGLB(file) {
  const buf = await readAsArrayBuffer(file);
  const dv = new DataView(buf);
  // Validate GLB header 'glTF' (0x46546C67) and version 2
  if (dv.getUint32(0, true) !== 0x46546C67) throw new Error('Not a GLB file.');
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error('Only GLB v2 is supported.');
  const length = dv.getUint32(8, true);
  let off = 12;
  let json = null; let binStart = null; let binLength = 0;
  while (off + 8 <= length) {
    const chunkLen = dv.getUint32(off, true); off += 4;
    const chunkType = dv.getUint32(off, true); off += 4;
    const chunkData = new Uint8Array(buf, off, chunkLen); off += chunkLen;
    if (chunkType === 0x4E4F534A) { // JSON
      json = JSON.parse(new TextDecoder('utf-8').decode(chunkData));
    } else if (chunkType === 0x004E4942) { // BIN
      binStart = (off - chunkLen);
      binLength = chunkLen;
    }
  }
  if (!json || binStart==null) throw new Error('Invalid GLB: missing JSON or BIN chunk.');

  const buffers = json.buffers || [];
  // Most GLBs embed a single buffer in BIN chunk; ignore external buffers
  const bufferViews = json.bufferViews || [];
  const accessors = json.accessors || [];

  const TYPE_COMPONENTS = { SCALAR:1, VEC2:2, VEC3:3, VEC4:4, MAT3:9, MAT4:16 };
  const CT_BYTES = { 5120:1, 5121:1, 5122:2, 5123:2, 5125:4, 5126:4 };

  function readAccessor(idx) {
    const acc = accessors[idx]; if (!acc) throw new Error('Bad accessor index '+idx);
    const ncomp = TYPE_COMPONENTS[acc.type];
    const bv = bufferViews[acc.bufferView];
    if (!bv) throw new Error('Missing bufferView for accessor '+idx);
    const byteOffset = (bv.byteOffset||0) + (acc.byteOffset||0);
    const byteStride = bv.byteStride || 0;
    const count = acc.count|0;
    const compType = acc.componentType|0;
    const compBytes = CT_BYTES[compType];
    const little = true;
    // In GLB, accessor offsets are relative to the start of the BIN chunk (buffer 0)
    const dvBin = new DataView(buf, binStart + byteOffset);
    // Reader for a component
    function getComp(baseByteOffset) {
      switch (compType) {
        case 5126: return dvBin.getFloat32(baseByteOffset, little);
        case 5125: return dvBin.getUint32(baseByteOffset, little);
        case 5123: return dvBin.getUint16(baseByteOffset, little);
        case 5121: return dvBin.getUint8(baseByteOffset);
        case 5122: return dvBin.getInt16(baseByteOffset, little);
        case 5120: return dvBin.getInt8(baseByteOffset);
        default: throw new Error('Unsupported componentType '+compType);
      }
    }
    const stride = byteStride && byteStride >= compBytes*ncomp ? byteStride : compBytes*ncomp;
    const out = new Array(count);
    for (let i=0;i<count;i++){
      const base = i*stride;
      const v = new Array(ncomp);
      for (let k=0;k<ncomp;k++) v[k] = getComp(base + k*compBytes);
      out[i] = v;
    }
    // Normalization: map integer types to [0,1] or [-1,1] correctly
    if (acc.normalized) {
      const norm = (val) => {
        switch (compType) {
          case 5121: /* UNSIGNED_BYTE */  return val / 255;         // 0..255 -> 0..1
          case 5123: /* UNSIGNED_SHORT */ return val / 65535;       // 0..65535 -> 0..1
          case 5120: /* BYTE */           return Math.max(-128, Math.min(127, val)) / 127;   // -128..127 -> ~[-1,1]
          case 5122: /* SHORT */          return val / 32767;       // -32768..32767 -> ~[-1,1]
          default: return val; // floats already in-range
        }
      };
      for (let i=0;i<out.length;i++){
        for (let k=0;k<out[i].length;k++) out[i][k] = norm(out[i][k]);
      }
    }
    return out;
  }

  function flattener(vals) { return vals; }

  const sceneIndex = (json.scene!=null ? json.scene : 0)|0;
  const scene = (json.scenes||[])[sceneIndex] || { nodes: [] };
  const nodes = json.nodes || [];
  const meshes = json.meshes || [];

  const tris = [];
  let anyColor = false;

  // Minimal 4x4 matrix + TRS utils
  function mulMat4(a,b){
    const o=new Array(16).fill(0);
    for(let r=0;r<4;r++) for(let c=0;c<4;c++) for(let k=0;k<4;k++) o[r*4+c]+=a[r*4+k]*b[k*4+c];
    return o;
  }
  function fromTRS(t,r,s){
    const tx=(t&&t[0])||0, ty=(t&&t[1])||0, tz=(t&&t[2])||0;
    const sx=(s&&s[0])||1, sy=(s&&s[1])||1, sz=(s&&s[2])||1;
    const qx=(r&&r[0])||0, qy=(r&&r[1])||0, qz=(r&&r[2])||0, qw=(r&&r[3])||1;
    const x2=qx+qx,y2=qy+qy,z2=qz+qz;
    const xx=qx*x2,yy=qy*y2,zz=qz*z2;
    const xy=qx*qy*2,xz=qx*qz*2,yz=qy*qz*2;
    const wx=qw*x2,wy=qw*y2,wz=qw*z2;
    const m=[
      (1-(yy+zz))*sx,(xy+wz)*sx,(xz-wy)*sx,0,
      (xy-wz)*sy,(1-(xx+zz))*sy,(yz+wx)*sy,0,
      (xz+wy)*sz,(yz-wx)*sz,(1-(xx+yy))*sz,0,
      tx,ty,tz,1
    ];
    return m;
  }
  function transformVec3(m,v){
    const x=v[0],y=v[1],z=v[2];
    return [
      m[0]*x+m[4]*y+m[8]*z+m[12],
      m[1]*x+m[5]*y+m[9]*z+m[13],
      m[2]*x+m[6]*y+m[10]*z+m[14]
    ];
  }

  function addMeshPrimitive(prim, worldMat) {
    const attrs = prim.attributes || {};
    const posAcc = attrs.POSITION;
    if (posAcc==null) return;
    const positions = readAccessor(posAcc); // each is VEC3
    const colorAcc = (attrs.COLOR_0!=null ? attrs.COLOR_0 : null);
    const hasColor = colorAcc!=null;
    let colors = null;
    if (hasColor) {
      const cVals = readAccessor(colorAcc); // VEC3 or VEC4
      colors = cVals.map(v => {
        const r = v[0], g = v[1], b = v[2];
        // values may be 0..1, 0..255, or 0..65535; normalize to 0..255
        const to255 = (x) => {
          if (x <= 1) return x*255;
          if (x > 255) return x/257; // map 0..65535 -> 0..255
          return x;
        };
        const rr = to255(r), gg = to255(g), bb = to255(b);
        return [Math.max(0,Math.min(255, rr))|0, Math.max(0,Math.min(255, gg))|0, Math.max(0,Math.min(255, bb))|0];
      });
    }
    // If no vertex colors, try material baseColorFactor as a constant color for this primitive
    if (!colors && prim.material!=null && json.materials && json.materials[prim.material]){
      const mat = json.materials[prim.material] || {};
      const pbr = mat.pbrMetallicRoughness || {};
      const f = pbr.baseColorFactor || [1,1,1,1];
      const to255 = (x)=> x<=1?x*255:(x>255?x/257:x);
      const C = [to255(f[0])|0, to255(f[1])|0, to255(f[2])|0];
      colors = new Array(positions.length).fill(0).map(()=>C);
    }
    const mode = prim.mode==null ? 4 : prim.mode; // default TRIANGLES
    if (mode !== 4) return; // only support TRIANGLES
    let indices = null;
    if (prim.indices!=null) {
      const idx = readAccessor(prim.indices).flat().map(n=>n|0);
      indices = idx;
    }
    const safeColor = (i) => (colors && colors[i]) ? colors[i] : [255,255,255];
    const readTri = (a,b,c) => {
      if (a>=positions.length || b>=positions.length || c>=positions.length) return;
      // Apply world transform if provided
      const va = worldMat ? transformVec3(worldMat, positions[a]) : positions[a];
      const vb = worldMat ? transformVec3(worldMat, positions[b]) : positions[b];
      const vc = worldMat ? transformVec3(worldMat, positions[c]) : positions[c];
      if (hasColor) {
        const ca = safeColor(a), cb = safeColor(b), cc = safeColor(c);
        tris.push([[va[0],va[1],va[2], ca[0],ca[1],ca[2]],
                   [vb[0],vb[1],vb[2], cb[0],cb[1],cb[2]],
                   [vc[0],vc[1],vc[2], cc[0],cc[1],cc[2]]]);
        anyColor = true;
      } else {
        if (colors) { // material color fallback
          const ca = safeColor(a), cb = safeColor(b), cc = safeColor(c);
          tris.push([[va[0],va[1],va[2], ca[0],ca[1],ca[2]],
                     [vb[0],vb[1],vb[2], cb[0],cb[1],cb[2]],
                     [vc[0],vc[1],vc[2], cc[0],cc[1],cc[2]]]);
          anyColor = true;
        } else {
          tris.push([[va[0],va[1],va[2]],[vb[0],vb[1],vb[2]],[vc[0],vc[1],vc[2]]]);
        }
      }
    };
    if (indices) {
      for (let i=0;i+2<indices.length;i+=3) readTri(indices[i],indices[i+1],indices[i+2]);
    } else {
      for (let i=0;i+2<positions.length;i+=3) readTri(i,i+1,i+2);
    }
  }

  function traverse(nodeIndex, parentMat) {
    const n = nodes[nodeIndex]; if (!n) return;
    const local = (n.matrix && n.matrix.length===16) ? n.matrix : fromTRS(n.translation, n.rotation, n.scale);
    const world = parentMat ? mulMat4(parentMat, local) : local;
    if (n.mesh!=null) {
      const m = meshes[n.mesh];
      if (m && m.primitives) for (const p of m.primitives) addMeshPrimitive(p, world);
    }
    const ch = n.children || [];
    for (const c of ch) traverse(c, world);
  }

  for (const n of (scene.nodes||[])) traverse(n, null);

  return { type: 'glb', tris, hasColor: anyColor };
}

/* ========== Transform / scale ========== */
function radians(d){ return d*Math.PI/180; }
function rotate(v, rx,ry,rz, cx,cy,cz) {
  let x=v[0]-cx, y=v[1]-cy, z=v[2]-cz;
  const crx=Math.cos(rx), srx=Math.sin(rx);
  const cry=Math.cos(ry), sry=Math.sin(ry);
  const crz=Math.cos(rz), srz=Math.sin(rz);
  // Rx
  let ny = y*crx - z*srx; let nz = y*srx + z*crx; y=ny; z=nz;
  // Ry
  let nx = x*cry + z*sry; nz = -x*sry + z*cry; x=nx; z=nz;
  // Rz
  nx = x*crz - y*srz; ny = x*srz + y*crz; x=nx; y=ny;
  return [x+cx,y+cy,z+cz];
}

function transformTris(tris, height, squashX, squashY, squashZ, zmb, zmt, rx,ry,rz, hasColor=false) {
  // raw bbox
  let minx=Infinity,miny=Infinity,minz=Infinity, maxx=-Infinity,maxy=-Infinity,maxz=-Infinity;
  for (const t of tris) {
    for (const v of t) {
      const x=v[0], y=v[1], z=v[2];
      if (x<minx) minx=x; if (x>maxx) maxx=x;
      if (y<miny) miny=y; if (y>maxy) maxy=y;
      if (z<minz) minz=z; if (z>maxz) maxz=z;
    }
  }
  const cx=(minx+maxx)/2, cy=(miny+maxy)/2, cz=(minz+maxz)/2;
  const RX=radians(rx), RY=radians(ry), RZ=radians(rz);

  // rotate + bbox
  const R = new Array(tris.length);
  let rminx=Infinity,rminy=Infinity,rminz=Infinity, rmaxx=-Infinity,rmaxy=-Infinity,rmaxz=-Infinity;
  for (let i=0;i<tris.length;i++){
    const [a,b,c]=tris[i];
    const ra = rotate(a, RX,RY,RZ, cx,cy,cz);
    const rb = rotate(b, RX,RY,RZ, cx,cy,cz);
    const rc = rotate(c, RX,RY,RZ, cx,cy,cz);
    const oa = hasColor ? [ra[0],ra[1],ra[2], a[3],a[4],a[5]] : ra;
    const ob = hasColor ? [rb[0],rb[1],rb[2], b[3],b[4],b[5]] : rb;
    const oc = hasColor ? [rc[0],rc[1],rc[2], c[3],c[4],c[5]] : rc;
    R[i] = [oa,ob,oc];
    for (const v of [oa,ob,oc]) {
      const x=v[0], y=v[1], z=v[2];
      if (x<rminx) rminx=x; if (x>rmaxx) rmaxx=x;
      if (y<rminy) rminy=y; if (y>rmaxy) rmaxy=y;
      if (z<rminz) rminz=z; if (z>rmaxz) rmaxz=z;
    }
  }
  // Centers
  const cXr = (rminx + rmaxx) / 2;
  const cYr = (rminy + rmaxy) / 2;
  const cZr = (rminz + rmaxz) / 2;

  // Base normalization: fit Z to available height, then apply per-axis squash
  const targetZ  = Math.max(1.0, height - zmb - zmt);
  const widthX = Math.max(1e-9, (rmaxx - rminx));
  const widthY = Math.max(1e-9, (rmaxy - rminy));
  const widthZ = Math.max(1e-9, (rmaxz - rminz));
  const sBaseZ = targetZ / widthZ;
  const allowedXY = Math.max(1.0, height); // keep XY roughly within height by default
  const sXYcap = allowedXY / Math.max(widthX, widthY);
  const sBase = Math.min(sBaseZ, sXYcap);

  // Half extents (raw) for debug only
  const hX = (rmaxx - rminx) / 2;
  const hY = (rmaxy - rminy) / 2;
  const hZ = (rmaxz - rminz) / 2;

  // scale + shift; center in XY always, center Z if uniform else align bottom to zmb
  for (let i=0;i<R.length;i++){
    const t=R[i];
    for (let k=0;k<3;k++){
      const v=t[k];
      const x=(v[0]-cXr)*sBase*squashX;
      const y=(v[1]-cYr)*sBase*squashY;
      const z=(v[2]-rminz)*sBase*squashZ + zmb; // anchor bottom at zmb
      v[0]=x; v[1]=y; v[2]=z;
    }
  }
  return { tris:R, bbox:{minx:(rminx-cXr)*sBase*squashX, maxx:(rmaxx-cXr)*sBase*squashX, miny:(rminy-cYr)*sBase*squashY, maxy:(rmaxy-cYr)*sBase*squashY },
           debug:{hX,hY,hZ,sBase,sXYcap,allowedXY,sX:squashX,sY:squashY,sZ:squashZ} };
}

/* ========== Voxelization ========== */
function spatialIndex(tris) {
  const grid = new Map(); // key "ix,iy" -> array of tri indices
  for (let idx=0; idx<tris.length; idx++){
    const [a,b,c] = tris[idx];
    const xs = [a[0],b[0],c[0]], ys=[a[1],b[1],c[1]];
    const minx = Math.floor(Math.min(...xs)), maxx = Math.ceil(Math.max(...xs));
    const miny = Math.floor(Math.min(...ys)), maxy = Math.ceil(Math.max(...ys));
    // Safety: skip triangles that would span absurdly many cells
    const spanX = Math.max(0, maxx - minx + 1);
    const spanY = Math.max(0, maxy - miny + 1);
    if (spanX * spanY > 200000) continue;
    for (let ix=minx; ix<=maxx; ix++){
      for (let iy=miny; iy<=maxy; iy++){
        const key = ix+","+iy;
        if (!grid.has(key)) grid.set(key, []);
        const arr = grid.get(key);
        if (arr.length < 20000) arr.push(idx);
      }
    }
  }
  return grid;
}
function rayHitsZ(ix, iy, tris, grid) {
  const hits = [];
  const ox=ix+0.5, oy=iy+0.5, oz=-1e9;
  const EPS=1e-9;
  const arr = grid.get(ix+","+iy) || [];
  if (arr.length > 20000) {
    throw new Error(`Cell (${ix},${iy}) too dense (${arr.length} tris). Reduce XY scale or increase squashZ.`);
  }
  for (const tIdx of arr) {
    const v0=tris[tIdx][0], v1=tris[tIdx][1], v2=tris[tIdx][2];
    const e1=[v1[0]-v0[0], v1[1]-v0[1], v1[2]-v0[2]];
    const e2=[v2[0]-v0[0], v2[1]-v0[1], v2[2]-v0[2]];
    const q=[-e2[1], e2[0], 0.0];
    const a=e1[0]*q[0]+e1[1]*q[1]+e1[2]*q[2];
    if (-EPS<a && a<EPS) continue;
    const f=1.0/a, sx=ox-v0[0], sy=oy-v0[1], sz=oz-v0[2];
    const u=f*(sx*q[0]+sy*q[1]+sz*q[2]); if (u<-EPS || u>1.0+EPS) continue;
    const c=[sy*e1[2]-sz*e1[1], sz*e1[0]-sx*e1[2], sx*e1[1]-sy*e1[0]];
    const v=f*(c[2]*1.0); if (v<-EPS || (u+v)>1.0+EPS) continue;
    const t=f*(e2[0]*c[0]+e2[1]*c[1]+e2[2]*c[2]);
    if (t>EPS) { hits.push(oz+t*1.0); }
  }
  if (hits.length > 100000) {
    throw new Error(`Too many ray intersections in one column (${hits.length}). Try reducing detail or scaling.`);
  }
  hits.sort((a,b)=>a-b);
  const ded=[]; let last=null;
  for (const z of hits) { if (last===null || Math.abs(z-last)>1e-6) { ded.push(z); last=z; } }
  return ded;
}
function mergeAndDilate(segs, gapClose, dilate, H) {
  if (!segs.length) return [];
  segs.sort((a,b)=>a[0]-b[0]);
  const out=[[segs[0][0], segs[0][1]]];
  for (let i=1;i<segs.length;i++){
    const [a,b]=segs[i];
    if (a<=out[out.length-1][1]+gapClose) out[out.length-1][1]=Math.max(out[out.length-1][1], b);
    else out.push([a,b]);
  }
  for (const s of out){ s[0]=Math.max(0, s[0]-dilate); s[1]=Math.min(H-1, s[1]+dilate); }
  return out;
}

/* ========== Palette & color picking ========== */
const DEFAULT_PALETTE = [
  [0,0,0],[255,255,255],[180,0,0],[0,170,0],[0,0,200],[190,120,0],
  [120,60,0],[200,200,0],[255,0,255],[0,230,230],[120,120,120],
  [60,60,60],[20,160,120],[220,160,140],[160,140,220],[230,180,60]
];
// Etheria 64-color palette (PALETTE_DATA[15] from Etheria)
const DEFAULT_PALETTE_64 = (() => {
  const hex = [
    null, // 0 transparent (reserved)
    '#a53618','#bf4917','#d07c14','#ff6000','#e3a64b','#18a889','#ffff97',
    '#aadb74','#82a859','#3d8a3d','#512800','#255525','#c69ac4','#168700','#6eb718',
    '#ccd302','#ffee00','#ff8f00','#a60e91','#ff0000','#a61d16','#8f0303','#c8fbfb',
    '#30244a','#eb00eb','#00226f','#152cb5','#ead9d9','#6ce2bd','#35abd6','#5decf5',
    '#471b6d','#ffffff','#a1a6b6','#8f8f8f','#686868','#4b4b4b','#2f2f2f','#212121',
    '#101010','#e6ca31','#265cff','#f66943','#b9fc09','#b4905a','#a78a49','#856f56',
    '#a05a0b','#6a431f','#352410','#cccccc','#8a8a5c','#dbb180','#cac48c','#69997e',
    '#498293','#2d5662','#19363f','#abd0fe','#ef7070','#fcccea','#c354cd','#6d2aa7'
  ];
  function hexToRgb(h){ if(!h) return null; const n=parseInt(h.slice(1),16); return [(n>>16)&255,(n>>8)&255,n&255]; }
  return hex.map(hexToRgb);
})();
function nearestPaletteIndex(r,g,b, palette) {
  let best=0, bd=1e12;
  for (let i=0;i<palette.length;i++){
    const p = palette[i];
    if (!p) continue; // skip transparent/unassigned
    const [pr,pg,pb]=p;
    const d=(r-pr)*(r-pr)+(g-pg)*(g-pg)+(b-pb)*(b-pb);
    if (d<bd){ bd=d; best=i; }
  }
  return best|0;
}
function firstInsideColumnColor(ix,iy,tris,grid, palette) {
  // Returns average triangle vertex color for the first interior span
  const hits=[]; const ox=ix+0.5, oy=iy+0.5, oz=-1e9, EPS=1e-9;
  const arr = grid.get(ix+","+iy) || [];
  for (const tIdx of arr) {
    const v0=tris[tIdx][0], v1=tris[tIdx][1], v2=tris[tIdx][2];
    const e1=[v1[0]-v0[0], v1[1]-v0[1], v1[2]-v0[2]];
    const e2=[v2[0]-v0[0], v2[1]-v0[1], v2[2]-v0[2]];
    const q=[-e2[1], e2[0], 0.0];
    const a=e1[0]*q[0]+e1[1]*q[1]+e1[2]*q[2];
    if (Math.abs(a)<EPS) continue;
    const f=1.0/a, sx=ox-v0[0], sy=oy-v0[1], sz=oz-v0[2];
    const u=f*(sx*q[0]+sy*q[1]+sz*q[2]); if (u<-EPS || u>1.0+EPS) continue;
    const c=[sy*e1[2]-sz*e1[1], sz*e1[0]-sx*e1[2], sx*e1[1]-sy*e1[0]];
    const v=f*(c[2]*1.0); if (v<-EPS || (u+v)>1.0+EPS) continue;
  const t=f*(e2[0]*c[0]+e2[1]*c[1]+e2[2]*c[2]); if (t>EPS) hits.push([oz+t, tIdx]);
  }
  if (hits.length<2) return null;
  hits.sort((A,B)=>A[0]-B[0]);
  const tIdx = hits[0][1];
  const v0=tris[tIdx][0], v1=tris[tIdx][1], v2=tris[tIdx][2];
  const r=((v0[3]+v1[3]+v2[3])/3)|0, g=((v0[4]+v1[4]+v2[4])/3)|0, b=((v0[5]+v1[5]+v2[5])/3)|0;
  return nearestPaletteIndex(r,g,b, palette);
}

function segmentColorsForColumn(ix,iy,tris,grid, finalSegs, palette){
  // Determine a color per final segment using the entry intersection triangle
  const ox=ix+0.5, oy=iy+0.5, oz=-1e9, EPS=1e-9;
  const arr = grid.get(ix+","+iy) || [];
  const hits=[]; // [z, triIndex]
  for (const tIdx of arr) {
    const v0=tris[tIdx][0], v1=tris[tIdx][1], v2=tris[tIdx][2];
    const e1=[v1[0]-v0[0], v1[1]-v0[1], v1[2]-v0[2]];
    const e2=[v2[0]-v0[0], v2[1]-v0[1], v2[2]-v0[2]];
    const q=[-e2[1], e2[0], 0.0];
    const a=e1[0]*q[0]+e1[1]*q[1]+e1[2]*q[2];
    if (Math.abs(a)<EPS) continue;
    const f=1.0/a, sx=ox-v0[0], sy=oy-v0[1], sz=oz-v0[2];
    const u=f*(sx*q[0]+sy*q[1]+sz*q[2]); if (u<-EPS || u>1.0+EPS) continue;
    const c=[sy*e1[2]-sz*e1[1], sz*e1[0]-sx*e1[2], sx*e1[1]-sy*e1[0]];
    const v=f*(c[2]*1.0); if (v<-EPS || (u+v)>1.0+EPS) continue;
    const t=f*(e2[0]*c[0]+e2[1]*c[1]+e2[2]*c[2]); if (t>EPS) hits.push([oz+t, tIdx]);
  }
  if (hits.length<2) return [];
  hits.sort((A,B)=>A[0]-B[0]);
  // Dedup nearly equal z intersections
  const ded=[]; let last=null;
  for (const h of hits){ if (last===null || Math.abs(h[0]-last[0])>1e-6){ ded.push(h); last=h; } }
  const colors=[];
  for (let s=0; s<finalSegs.length; s++){
    const start = finalSegs[s][0] + 1e-3; // small epsilon above start
    let entryIdx = 0;
    for (let i=0;i<ded.length;i+=2){ if (ded[i][0] <= start) entryIdx = i; else break; }
    const tIdx = ded[entryIdx][1];
    const v0=tris[tIdx][0], v1=tris[tIdx][1], v2=tris[tIdx][2];
    const r=((v0[3]+v1[3]+v2[3])/3)|0, g=((v0[4]+v1[4]+v2[4])/3)|0, b=((v0[5]+v1[5]+v2[5])/3)|0;
    colors.push(nearestPaletteIndex(r,g,b, palette));
  }
  return colors;
}

/* ========== Main conversion ========== */
async function convert() {
  try {
    const f = document.getElementById('file').files[0];
    if (!f){ setStatus("No file", true); return; }
    setStatus("Reading…");
    const height = +document.getElementById('height').value;
    const squashX = +(document.getElementById('squashX').value || 1);
    const squashY = +(document.getElementById('squashY').value || 1);
    const squashZ = +(document.getElementById('squashZ').value || 1);
    // Fixed default color for STL output; hidden from UI
    const colorIndex = 15;
    const rx = +document.getElementById('rx').value;
    const ry = +document.getElementById('ry').value;
    const rz = +document.getElementById('rz').value;
    const zmb = +document.getElementById('zmb').value;
    const zmt = +document.getElementById('zmt').value;
    const uniform = false; // removed scaling; uniform no longer applies
    const gapClose = +document.getElementById('gapClose').value;
    const dilateZ = +document.getElementById('dilateZ').value;
    const coloredMode = document.getElementById('coloredMode').checked;
    const surfaceOnly = document.getElementById('surfaceOnly').checked;
    const skin = Math.max(1, (+document.getElementById('skin').value|0) || 1);

    let parsed, hasColor=false;
    if (/\.(ply)$/i.test(f.name)) {
      parsed = await parsePLY(f);
      hasColor = true;
    } else if (/\.(stl)$/i.test(f.name)) {
      parsed = await parseSTL(f);
      hasColor = false;
    } else if (/\.(glb)$/i.test(f.name)) {
      parsed = await parseGLB(f);
      hasColor = !!parsed.hasColor;
    } else if (/\.(blend)$/i.test(f.name)) {
      setStatus(".blend not supported in-browser. Export PLY (ASCII, include Color) or STL.", true);
      return;
    } else {
      setStatus("Unsupported extension. Use .stl, .ply or .glb", true);
      return;
    }

    setStatus("Transforming…");
    const T = transformTris(parsed.tris, height, squashX, squashY, squashZ, zmb, zmt, rx, ry, rz, hasColor);
    // Decide palette early for color picking
    const usingPalette64 = (parsed?.type === 'glb') && hasColor && coloredMode;
    const activePalette = usingPalette64 ? DEFAULT_PALETTE_64 : DEFAULT_PALETTE;

    setStatus("Voxelizing…");
    // Find XY limits from tris and guard against excessive grids (avoid spread on huge arrays)
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (const t of T.tris) {
      const a=t[0], b=t[1], c=t[2];
      const ax=a[0], ay=a[1], bx=b[0], by=b[1], cx=c[0], cy=c[1];
      if (ax<minx) minx=ax; if (ax>maxx) maxx=ax;
      if (bx<minx) minx=bx; if (bx>maxx) maxx=bx;
      if (cx<minx) minx=cx; if (cx>maxx) maxx=cx;
      if (ay<miny) miny=ay; if (ay>maxy) maxy=ay;
      if (by<miny) miny=by; if (by>maxy) maxy=by;
      if (cy<miny) miny=cy; if (cy>maxy) maxy=cy;
    }
    minx = Math.floor(minx) - 1; maxx = Math.ceil(maxx) + 1;
    miny = Math.floor(miny) - 1; maxy = Math.ceil(maxy) + 1;
    const estCols = Math.max(0, (maxx - minx + 1)) * Math.max(0, (maxy - miny + 1));
    const MAX_XY_CELLS = 1000000; // safety cap to avoid runaway memory/stack
    if (estCols > MAX_XY_CELLS) {
      throw new Error(`XY extent too large for voxelization (cells=${estCols.toLocaleString()}). ` +
        `Reduce Height or squash X/Y (or increase squashZ) to shrink XY footprint.`);
    }
    const grid = spatialIndex(T.tris);

    const runs = {};
    const colors = {}; // only used for PLY
    let columns = 0;

    for (let ix=minx; ix<=maxx; ix++){
      for (let iy=miny; iy<=maxy; iy++){
        const hits = rayHitsZ(ix,iy,T.tris,grid);
        if (hits.length<2) continue;
        const segs=[];
        for (let i=0;i<hits.length;i+=2){
          if (i+1>=hits.length) break;
          // Inclusive rounding so we don't lose the top/bottom layer
          const lo = Math.ceil(hits[i] - 1e-6)|0;
          const hi = Math.floor(hits[i+1] + 1e-6)|0;
          if (hi>=lo) segs.push([lo,hi]);
        }
        if (!segs.length) continue;

        let finalSegs;
        if (surfaceOnly) {
          const skins=[];
          for (const [lo,hi] of segs){
            const a0=lo, a1=Math.min(lo+skin-1, hi);
            const b0=Math.max(hi-skin+1, lo), b1=hi;
            skins.push([a0,a1]);
            if (b0>a1) skins.push([b0,b1]);
          }
          finalSegs = mergeAndDilate(skins, 0, dilateZ, height);
        } else {
          finalSegs = mergeAndDilate(segs, gapClose, dilateZ, height);
        }
        if (!finalSegs.length) continue;
        const key = ix+","+iy;
        runs[key] = finalSegs; columns++;
        if (hasColor && coloredMode) {
          const segCols = segmentColorsForColumn(ix,iy,T.tris,grid, finalSegs, activePalette);
          if (segCols.length) colors[key] = segCols;
        }
      }
    }

    setStatus("Generating code…");

    const MAX_COLUMNS_FOR_CODE = 250000; // safety: JSON stringify in textarea can blow stack/memory
    if (columns > MAX_COLUMNS_FOR_CODE) {
      throw new Error(`Output too large to inline as code (XY columns=${columns.toLocaleString()}). ` +
        `Use Download JSON, or reduce Height / increase squashZ / reduce squashX/Y.`);
    }

    const header = `// AUTOGENERATED – Paste into Etheria Builder. Set Height to ${height}. Palette=${usingPalette64?64:16}.\n`;
    const runsJSON = JSON.stringify(runs);
    let code;
    if (hasColor && coloredMode) {
      const colorsJSON = JSON.stringify(colors);
      code = `${header}
const runs = ${runsJSON};
const colors = ${colorsJSON}; // map 'x,y' -> [colorIndex per segment]
const key = x + ',' + y;
const segs = runs[key];
if (segs) {
  for (let s=0; s<segs.length; s++){
    const lo = segs[s][0], hi = segs[s][1];
    if (z >= lo && z <= hi) { buildArray[i] = (colors[key] && colors[key][s])|0; break; }
  }
}
`;
    } else {
      code = `${header}
const runs = ${runsJSON};
const COLOR = ${ (colorIndex|0) };
const key = x + ',' + y;
const segs = runs[key];
if (segs) {
  for (let s=0; s<segs.length; s++){
    const lo = segs[s][0], hi = segs[s][1];
    if (z >= lo && z <= hi) { buildArray[i] = COLOR; break; }
  }
}
`;
    }

    document.getElementById('out').value = code;
    document.getElementById('summary').textContent =
      `Triangles: ${parsed.tris.length.toLocaleString()}  |  XY columns: ${columns.toLocaleString()}  |  Colored: ${hasColor && coloredMode ? 'yes' : 'no'} | Palette: ${usingPalette64?64:16}`;
    const dbg = T.debug || {};
    document.getElementById('meta').textContent =
      `Params → Height=${height}, squash=(${squashX},${squashY},${squashZ}), rot=(${rx},${ry},${rz}), margins z=[${zmb},${zmt}], ` +
      `gapClose=${gapClose}, dilateZ=${dilateZ}, surfaceOnly=${surfaceOnly}, skin=${skin} | ` +
      `extents(hx,hy,hz)=${(dbg.hX||0).toFixed(2)},${(dbg.hY||0).toFixed(2)},${(dbg.hZ||0).toFixed(2)} baseScale=${(dbg.sBase||0).toFixed(4)}`;

    // keep last data for JSON export
    window._lastRuns = runs; window._lastColors = (hasColor && coloredMode) ? colors : null;
    window._lastPaletteSize = usingPalette64 ? 64 : 16;

    setStatus("Done");
  } catch (err) {
    console.error(err);
    setStatus("Error: " + (err?.message || err), true);
  }
}
function setStatus(msg, warn=false){
  const el = document.getElementById('status');
  el.textContent = msg;
  el.style.borderColor = warn ? '#e7902c' : 'var(--border)';
  el.style.color = warn ? 'var(--warn)' : 'var(--muted)';
}

/* ========== Wire up UI ========== */
document.getElementById('convert').addEventListener('click', convert);
document.getElementById('copy').addEventListener('click', ()=>{
  const ta = document.getElementById('out');
  ta.select(); ta.setSelectionRange(0, ta.value.length);
  document.execCommand('copy');
  setStatus("Copied ✓");
});
document.getElementById('download').addEventListener('click', ()=>{
  const payload = {
    runs: window._lastRuns || {},
    colors: window._lastColors || undefined,
    meta: {
      generatedAt: new Date().toISOString()
    }
  };
  const blob = new Blob([JSON.stringify(payload)], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'etheria-runs.json';
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  setStatus("JSON downloaded ✓");
});
