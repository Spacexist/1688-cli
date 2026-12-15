// Static illustration. A fixed seed keeps the star field stable across reloads.
export function drawOrbit(canvas) {
  const c = canvas.getContext("2d");
  if (!c) return;
  const tau = 2 * Math.PI;
  let seed = 39;
  function rand() {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  }
  function glow(x, y, r, rgb, alpha) {
    const g = c.createRadialGradient(x,y,0,x,y,r);
    g.addColorStop(0, `rgba(${rgb},${alpha})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    c.fillStyle = g;
    c.fillRect(x-r,y-r,2*r,2*r);
  }
  function star(x,y,r,color) {
    glow(x,y,3*r,"255,177,147",.32);
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(x,y-r);
    for (const [a,b] of [[.78,0],[0,1],[-.78,0],[0,-1]]) c.quadraticCurveTo(x,y,x+a*r,y+b*r);
    c.fill();
  }
  c.scale(2,2);
  c.translate(376,276);
  glow(40,10,270,"104,61,203",.22);
  glow(-78,-62,208,"244,91,69",.23);
  for (let i=0;i<1100;i++) {
    const x=rand()*684-342, y=rand()*504-252;
    c.globalAlpha = rand() * Math.max(0, 1-Math.hypot(x/346,y/255));
    c.fillStyle = i%3 ? "#ede3ff" : "#ffbf97";
    const d=rand()*1.9;
    c.fillRect(x,y,d,d);
  }
  c.globalAlpha = 1;
  c.rotate(-.37);
  const band = c.createLinearGradient(-288,0,292,0);
  ["#ff9460","#ffd8b0","#ff8c78","#d973be","#a990ff","#684dff"].forEach((s,i)=>band.addColorStop(i/5,s));
  function rings(front) {
    c.strokeStyle = band;
    for (let i=0;i<46;i++) {
      const r = i<4 ? [184,221,281,316][i] : 225+(i-4)*.94;
      c.beginPath();
      c.ellipse(0,0,r,r*.241,0,front ? 0 : Math.PI,front ? Math.PI : tau);
      c.globalAlpha = i<4 ? .64 : i===14 ? 1 : .09+rand()*.56;
      c.lineWidth = i===14 ? 1.8 : i<4 ? .56 : .15+rand()*.6;
      c.stroke();
    }
    for (let i=0;i<3400;i++) {
      const a=rand()*Math.PI+(front ? 0 : Math.PI),r=203+rand()*74;
      c.fillStyle=band;
      c.globalAlpha=rand()*.9;
      c.fillRect(r*Math.cos(a),r*.24*Math.sin(a)+rand()*8-4,rand()*1.5,.9);
    }
    c.globalAlpha=1;
  }
  rings(false);
  const radius=156;
  const body=c.createRadialGradient(-88,-126,5,-44,-45,205);
  ["#ffdda8","#ed8267","#984775","#462365","#150e32","#090a1d"].forEach((s,i)=>body.addColorStop(i/5,s));
  c.beginPath(); c.arc(0,0,radius,0,tau);
  c.fillStyle=body; c.fill();
  c.save(); c.clip();
  c.globalCompositeOperation="lighter";
  for (let i=0;i<=191;i++) {
    const lat=i*Math.PI/191;
    const y=-Math.cos(lat)*radius, w=Math.sin(lat)*radius;
    const n=Math.ceil(w*1.45);
    const intensity=.26+.18*Math.sin(lat*18)+.11*Math.cos(lat*49);
    for (let j=0;j<n;j++) {
      const a=j*Math.PI/n;
      const x=-w*Math.cos(a), z=w*Math.sin(a);
      const py=y*.974+z*.226 + 2.8*Math.sin(a*3+lat*9)*Math.sin(lat);
      const edge=(1-z/radius)**3;
      c.fillStyle= x>32 || py>62 ? "#9467ff" : "#ff9675";
      c.globalAlpha=Math.min(.95,(intensity+.88*edge)*(.3+rand()));
      c.fillRect(x,py,.72+rand()*.74,.7+rand()*.65);
    }
  }
  c.restore();
  c.strokeStyle=band;
  c.beginPath(); c.arc(0,0,radius,0,tau); c.lineWidth=1; c.stroke();
  glow(-92,-113,83,"255,163,99",.45);
  rings(true);
  c.setTransform(2,0,0,2,752,552);
  for(const [x,y,r] of [[-264,105,11],[252,-155,13],[124,176,8],[-182,-138,6],[204,62,5],[-218,164,4]]) star(x,y,r,"#ffebce");
  glow(-164,118,50,"255,140,72",.44);
  star(-164,118,16,"#fffaf4");
  glow(175,-110,26,"174,131,255",.64);
  star(175,-110,9,"#f9efff");
  c.beginPath(); c.arc(165,-164,13,0,tau);
  const moon=c.createRadialGradient(158,-172,1,163,-166,16);
  moon.addColorStop(0,"#ffd7a6"); moon.addColorStop(.4,"#ed886b"); moon.addColorStop(1,"#371c49");
  c.fillStyle=moon; c.fill();
}
