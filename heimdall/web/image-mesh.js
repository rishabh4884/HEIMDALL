// Mesh points describe detector *edges*. Back-transform every check into native pixels.
export const MAX_ALIGNMENT_ERROR = .08;

export function imageTransform(image, project) {
  const { width:w, height:h, mesh_cells:n, icrs_deg:grid } = image;
  if (!(Number.isInteger(n) && n >= 2 && n <= 64 && grid?.length === (n+1)**2 &&
      Number.isInteger(w) && Number.isInteger(h) && w>0 && h>0)) return null;
  const points = [];
  let x=0,y=0,ax=0,ay=0,bx=0,by=0,s=0,t=0;
  for (let i=0; i<grid.length; i++) {
    const u = (i%(n+1)/n-.5)*w, v = (Math.floor(i/(n+1))/n-.5)*h;
    const pair=grid[i];
    if (!Array.isArray(pair) || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || Math.abs(pair[1])>90) return null;
    const [px,py] = project(pair[0],pair[1]);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    points.push([u,v,px,py]);
    x+=px; y+=py; ax+=px*u; ay+=py*u; bx+=px*v; by+=py*v; s+=u*u; t+=v*v;
  }
  x/=points.length; y/=points.length;
  ax/=s; ay/=s; bx/=t; by/=t;
  const det=ax*by-ay*bx;
  if (!Number.isFinite(det) || Math.abs(det)<1e-14) return null;
  let maxError=0;
  for (const [u,v,px,py] of points) {
    const dx=px-x,dy=py-y;
    maxError=Math.max(maxError,Math.hypot((dx*by-dy*bx)/det-u,(dy*ax-dx*ay)/det-v));
  }
  const tx=x-(ax*w+bx*h)/2, ty=y-(ay*w+by*h)/2;
  return { matrix:[ax,ay,bx,by,tx,ty], maxError, aligned:maxError<=MAX_ALIGNMENT_ERROR,
    pxToSky:(u,v) => [tx+ax*u+bx*v,ty+ay*u+by*v],
    skyToPx:(x,y) => [((x-tx)*by-(y-ty)*bx)/det,((y-ty)*ax-(x-tx)*ay)/det] };
}

export function imagePixel(image,transform,x,y) {
  if (!transform?.aligned || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const [u,v] = transform.skyToPx(x,y).map(Math.floor);
  if (u<0 || v<0 || u>=image.width || v>=image.height) return null;
  const i=v*image.width+u;
  return { x:u+image.left, y:v+image.bottom, value:image.mask[i]===2 ? null : image.data[i], mask:image.mask[i] };
}
