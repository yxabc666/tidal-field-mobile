
(() => {
  "use strict";
  const MAX_SPLATS = 6;
  const REVISION = "1.0.0";
  const elements = new WeakMap();
  const scopes = new WeakMap();
  const modeText = {webgl:"动效开启",fallback:"动效开启",static:"静态模式",off:"动效关闭"};
  const clamp = (n,min,max) => Math.max(min,Math.min(max,n));
  const bounded = (value,base,min,max) => Number.isFinite(value) ? clamp(value,min,max) : base;
  function color(value,fallback) {
    const hex = typeof value==="string" && /^#[\da-f]{6}$/i.test(value) ? value : fallback;
    return {hex,rgb:[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255)};
  }

  // Splat, advection and pressure passes adapted from Pavel Dobryakov's MIT
  // https://github.com/PavelDoGreat/WebGL-Fluid-Simulation
  // License: PavelDobryakov-MIT.txt
  function fluid(canvas, field, config, coarse) {
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power"
    });
    if (!gl || !gl.getExtension("EXT_color_buffer_float")) return null;
    const linear = Boolean(gl.getExtension("OES_texture_float_linear"));
    const programs = [];
    const vertex = `#version 300 es
      out vec2 uv;
      void main() {
        vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
        uv = p;
        gl_Position = vec4(p*2.0-1.0,0.0,1.0);
      }
    `;
    const preamble = `#version 300 es
      precision highp float;
      precision highp sampler2D;
      in vec2 uv;
      out vec4 pixel;
      uniform sampler2D a, b;
      uniform vec2 cell;
      #define L (uv-vec2(cell.x,0.0))
      #define R (uv+vec2(cell.x,0.0))
      #define B (uv-vec2(0.0,cell.y))
      #define T (uv+vec2(0.0,cell.y))
    `;
    const sample = linear
      ? "vec4 smoothSample(sampler2D tex, vec2 p) { return texture(tex,p); }"
      : `
        vec4 smoothSample(sampler2D tex, vec2 p) {
          vec2 size = vec2(textureSize(tex,0)), pos = p*size-.5;
          vec2 f = fract(pos), q = (floor(pos)+.5)/size, d = 1.0/size;
          return mix(mix(texture(tex,q),texture(tex,q+vec2(d.x,0)),f.x),
            mix(texture(tex,q+vec2(0,d.y)),texture(tex,q+d),f.x),f.y);
        }
      `;
    function shader(type, text) {
      const result = gl.createShader(type);
      gl.shaderSource(result, text);
      gl.compileShader(result);
      if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) {
        const reason = gl.getShaderInfoLog(result);
        gl.deleteShader(result);
        throw new Error(reason);
      }
      return result;
    }
    const quad = shader(gl.VERTEX_SHADER, vertex);
    function program(fragment) {
      const stage = shader(gl.FRAGMENT_SHADER, preamble + sample + fragment);
      const result = gl.createProgram();
      gl.attachShader(result, quad);
      gl.attachShader(result, stage);
      gl.linkProgram(result);
      gl.deleteShader(stage);
      if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(result));
      const uniforms = {};
      for (let i = 0; i < gl.getProgramParameter(result, gl.ACTIVE_UNIFORMS); i++) {
        const uniform = gl.getActiveUniform(result,i).name;
        uniforms[uniform.replace("[0]","")] = gl.getUniformLocation(result,uniform);
      }
      programs.push(result);
      return { id:result, u:uniforms };
    }

    const transport = program(`
      uniform float dt, clock, aspect, isDye, decay;
      uniform int count;
      uniform vec4 stamps[6], impulses[6];
      void main() {
        vec2 r = uv*vec2(aspect,1.0);
        vec2 speed = smoothSample(a,uv).xy;
        vec2 breeze = vec2(7.0*sin(r.y*7.0+clock*.65)+10.0, 8.0*cos(r.x*5.0+clock*.54));
        vec4 payload = smoothSample(b,uv-dt*(speed+breeze)*cell);
        payload /= 1.0 + dt*mix(.8,decay,isDye);
        for (int i=0; i<6; ++i) {
          if (i>=count) break;
          vec2 p = (uv-stamps[i].xy)*vec2(aspect,1.0);
          float radius = stamps[i].z;
          float amount = stamps[i].w;
          vec4 impulse = impulses[i];
          float splat = exp(-dot(p,p)/radius);
          if (isDye>.5) {
            payload.xy += impulse.zw * amount * splat;
          } else {
            vec2 rotation = vec2(-p.y,p.x)*sqrt(1.0/radius);
            payload.xy += (impulse.xy+rotation*24.0*amount)*splat;
          }
        }
        pixel = vec4(clamp(payload.xy,vec2(-180.0),vec2(mix(180.0,5.0,isDye))),0,1);
      }
    `);
    const derivatives = program(`
      void main() {
        vec2 c=texture(a,uv).xy, l=texture(a,L).xy, r=texture(a,R).xy;
        vec2 t=texture(a,T).xy, g=texture(a,B).xy;
        float divergence=.5*((R.x>1.0?-c.x:r.x)-(L.x<0.0?-c.x:l.x)
          +(T.y>1.0?-c.y:t.y)-(B.y<0.0?-c.y:g.y));
        pixel=vec4(.5*(r.y-l.y-t.x+g.x), divergence,0,1);
      }
    `);
    const curl = program(`
      uniform float dt;
      void main() {
        vec2 force=.5*vec2(abs(texture(b,T).x)-abs(texture(b,B).x),
                           abs(texture(b,R).x)-abs(texture(b,L).x));
        force *= 29.0 * texture(b,uv).x / (length(force)+.0001);
        force.y *= -1.0;
        pixel = vec4(clamp(texture(a,uv).xy+dt*force,-180.0,180.0),0,1);
      }
    `);
    const jacobi = program(`
      uniform float relax;
      void main() {
        float neighbors = texture(a,L).x+texture(a,R).x+texture(a,T).x+texture(a,B).x;
        pixel=vec4((neighbors*relax-texture(b,uv).y)*.25,0,0,1);
      }
    `);
    const gradient = program(`
      void main() {
        vec2 slope=vec2(texture(b,R).x-texture(b,L).x,texture(b,T).x-texture(b,B).x);
        pixel=vec4(texture(a,uv).xy-slope,0,1);
      }
    `);
    const display = program(`
      uniform float clock, aspect, scroll, brightness, gridStrength;
      uniform vec3 warmColor, coldColor, baseColor;
      uniform vec2 resolution;
      float hash(vec2 p) {
        vec3 q=fract(vec3(p.xyx)*.1031);
        q+=dot(q,q.yzx+33.33);
        return fract((q.x+q.y)*q.z);
      }
      float noise(vec2 p) {
        vec2 i=floor(p), f=fract(p);
        f=f*f*(3.0-2.0*f);
        return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.0),f.x),f.y);
      }
      float stream(vec2 p, float t, float direction) {
        float wave = p.y + .15*sin(p.x*4.3 + direction*t) + .065*sin(p.x*10.0-t*1.26);
        float detail = noise(vec2(p.x*4.9-direction*t*.82,wave*6.4+t*.28));
        wave += .23*(detail-.5);
        float spine=exp(-abs(wave)*11.0), skirt=exp(-abs(wave)*4.0);
        float threads=pow(.5+.5*sin(wave*61.0+detail*10.0+t*direction*1.7),7.0);
        return (skirt*.24 + spine*(.21+.82*threads))*(.60+.40*detail);
      }
      void main() {
        vec2 wake=clamp(smoothSample(b,uv).xy,-130.0,130.0)*cell*.071;
        vec2 p=(uv-wake-.5)*vec2(aspect,1.0);
        float t=clock*.89;
        float bank=.16*sin(scroll*.88);
        float warm=stream(vec2(p.x, p.y-.253-p.x*.37+bank),t,1.0);
        float cold=stream(vec2(-p.x,p.y-.12+p.x*.33-bank),t+.8,-1.0);
        float lower=stream(vec2(p.x,p.y+.28-p.x*.12-bank),t+2.2,-1.0);
        warm *= .35+.65*(1.0-smoothstep(.28,.86,uv.x));
        cold *= .38+.62*smoothstep(.22,.90,uv.x);
        float haze=noise(p*3.3+vec2(t*.37, -t*.21));
        vec2 dye=max(vec2(0), smoothSample(a,uv).xy);
        vec2 depth=clamp(1.0-exp(-dye*.98),0.0,1.0);
        vec2 light=clamp(1.0-exp(-dye*1.67),0.0,1.0);
        vec3 ember=warmColor, ice=coldColor;
        vec3 color=vec3(0);
        color+=ember*(warm*.61 + haze*.028);
        color+=ice*(cold*.67 + lower*.22 + (1.0-haze)*.035);
        color+=ember*(depth.x*.36 + pow(light.x,3.8)*.41);
        color+=ice*(depth.y*.37 + pow(light.y,3.8)*.40);
        float rim=length(depth-smoothSample(a,uv+vec2(.004,-.004)).xy/(1.0+smoothSample(a,uv+vec2(.004,-.004)).xy));
        color+=vec3(.15,.24,.27)*min(rim,.33);
        vec2 grid=abs(fract(gl_FragCoord.xy/max(resolution.y*.081,1.0)+.5)-.5);
        color+=gridStrength*vec3(.035,.045,.055)*(1.0-smoothstep(.004,.023,min(grid.x,grid.y)));
        color*=.90+.1*(1.0-smoothstep(.18,.88,length(uv-.5)));
        pixel=vec4(min(baseColor + color*brightness,vec3(.88,.86,.90)),1.0);
      }
    `);
    gl.deleteShader(quad);
    gl.disable(gl.BLEND);
    const vao=gl.createVertexArray();
    gl.bindVertexArray(vao);

    let width=0, height=0, aspect=1;
    let velocity, dye, pressure, derivativesBuffer, targets=[];
    let frameCell=[1,1];
    const stampData=new Float32Array(MAX_SPLATS*4);
    const impulseData=new Float32Array(MAX_SPLATS*4);

    function target(w,h) {
      const texture=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,texture);
      const filter=linear?gl.LINEAR:gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,filter);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,filter);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,w,h,0,gl.RGBA,gl.HALF_FLOAT,null);
      const fbo=gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,texture,0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE) throw new Error("Fluid framebuffer is unavailable");
      gl.clearColor(0,0,0,0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const result={texture,fbo,w,h};
      targets.push(result);
      return result;
    }

    function resize() {
      const rect=field.getBoundingClientRect();
      const scale=Math.min(coarse.matches ? .79 : .92,config.resolution/rect.width,(config.resolution*2/3)/rect.height);
      width=Math.max(1,Math.round(rect.width*scale));
      height=Math.max(1,Math.round(rect.height*scale));
      if (canvas.width===width && canvas.height===height && velocity) return;
      canvas.width=width;
      canvas.height=height;
      aspect=width/height;
      for (const old of targets) {
        gl.deleteTexture(old.texture);
        gl.deleteFramebuffer(old.fbo);
      }
      targets=[];
      const short=Math.round((coarse.matches ? 69 : 100)*config.quality);
      const w=Math.max(4,Math.min(320,Math.round(short*Math.max(1,aspect))));
      const h=Math.max(4,Math.min(320,Math.round(short*Math.max(1,1/aspect))));
      frameCell=[1/w,1/h];
      velocity=[target(w,h),target(w,h)];
      pressure=[target(w,h),target(w,h)];
      derivativesBuffer=target(w,h);
      dye=[target(Math.round(w*1.48),Math.round(h*1.48)),target(Math.round(w*1.48),Math.round(h*1.48))];
    }

    function prepare(pass, into, a, b) {
      gl.useProgram(pass.id);
      gl.bindFramebuffer(gl.FRAMEBUFFER,into?.fbo ?? null);
      gl.viewport(0,0,into?.w ?? width,into?.h ?? height);
      const u=pass.u;
      gl.uniform2fv(u.cell,frameCell);
      if (a) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D,a.texture);
        gl.uniform1i(u.a,0);
      }
      if (b) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D,b.texture);
        gl.uniform1i(u.b,1);
      }
      return u;
    }
    function run(pass, into, a, b) {
      prepare(pass,into,a,b);
      gl.drawArrays(gl.TRIANGLES,0,3);
    }
    function advect(buffers, flow, dt, clock, count, isDye) {
      const u=prepare(transport,buffers[1],flow,buffers[0]);
      gl.uniform1f(u.dt,dt);
      gl.uniform1f(u.clock,clock);
      gl.uniform1f(u.decay,config.decay);
      gl.uniform1f(u.aspect,aspect);
      gl.uniform1f(u.isDye,isDye);
      gl.uniform1i(u.count,count);
      gl.uniform4fv(u.stamps,stampData);
      gl.uniform4fv(u.impulses,impulseData);
      gl.drawArrays(gl.TRIANGLES,0,3);
      buffers.reverse();
    }
    function draw(dt, now, offset, marks) {
      resize();
      if (dt>0) {
        for(let i=0;i<marks.length;i++) {
          const {x,y,dx,dy,amount,color}=marks[i];
          stampData.set([x,y,coarse.matches ? .0034 : .0018,amount],i*4);
          impulseData.set([dx*1900*config.pointerStrength,dy*1900*config.pointerStrength,
            1.27*(1-color)*config.pointerStrength,1.31*color*config.pointerStrength],i*4);
        }
        advect(velocity,velocity[0],dt,now,marks.length,0);
        run(derivatives,derivativesBuffer,velocity[0]);
        const u=prepare(curl,velocity[1],velocity[0],derivativesBuffer);
        gl.uniform1f(u.dt,dt);
        gl.drawArrays(gl.TRIANGLES,0,3);
        velocity.reverse();
        for(let i=0;i<5;i++) {
          const pressureUniforms=prepare(jacobi,pressure[1],pressure[0],derivativesBuffer);
          gl.uniform1f(pressureUniforms.relax,i===0 ? .72 : 1);
          gl.drawArrays(gl.TRIANGLES,0,3);
          pressure.reverse();
        }
        run(gradient,velocity[1],velocity[0],pressure[0]);
        velocity.reverse();
        advect(dye,velocity[0],dt,now,marks.length,1);
      }
      const u=prepare(display,null,dye[0],velocity[0]);
      gl.uniform1f(u.clock,now);
      gl.uniform1f(u.aspect,aspect);
      gl.uniform1f(u.scroll,offset);
      gl.uniform1f(u.brightness,config.brightness);
      gl.uniform1f(u.gridStrength,config.gridStrength);
      gl.uniform3fv(u.baseColor,config.base.rgb);
      gl.uniform3fv(u.warmColor,config.warm.rgb);
      gl.uniform3fv(u.coldColor,config.cool.rgb);
      gl.uniform2f(u.resolution,width,height);
      gl.drawArrays(gl.TRIANGLES,0,3);
    }
    function clear() {
      gl.clearColor(0,0,0,0);
      for (const item of targets) {
        gl.bindFramebuffer(gl.FRAMEBUFFER,item.fbo);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    }
    function destroy() {
      for (const {texture,fbo} of targets) {
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(texture);
      }
      targets=[];
      for (const p of programs) gl.deleteProgram(p);
      gl.deleteVertexArray(vao);
    }
    return {draw,clear,destroy};
  }

  function fallbackWake(layer, field, config) {
    const ink = layer.getContext("2d");
    if (!ink) return null;
    let wake = [];
    return {
      clear() {
        wake = [];
        ink.clearRect(0, 0, layer.width, layer.height);
      },
      draw(dt, clock, marks) {
        const w = Math.round(field.clientWidth*.65), h = Math.round(field.clientHeight*.65);
        if (layer.width!==w || layer.height!==h) {
          layer.width=w;
          layer.height=h;
          wake=[];
        }
        for (const mark of marks) wake.push({...mark,age:0});
        ink.clearRect(0,0,w,h);
        ink.lineCap="round";
        ink.globalCompositeOperation="lighter";
        for (const p of wake) {
          p.age += dt;
          const life=2.25/config.decay;
          const fade = Math.max(0,1-p.age/life);
          const bend = Math.sin(clock*2+p.y*17)*p.age;
          const x=(p.x+p.dx*p.age*2.8+bend*.023)*w;
          const y=(1-p.y-p.dy*p.age*2.8-.035*p.age)*h;
          const endX=x-p.dx*w*1.7+18*bend;
          const endY=y+p.dy*h*1.7+22*bend;
          const rgb=(p.color>.55?config.cool:config.warm).rgb.map(n=>Math.round(n*255)).join(",");
          const color=ink.createLinearGradient(endX,endY,x,y);
          color.addColorStop(0,"transparent");
          color.addColorStop(1,"rgba("+rgb+","+Math.min(1,fade*.30*config.pointerStrength*config.brightness)+")");
          ink.strokeStyle=color;
          ink.lineWidth=(4+22*p.amount)*(1+p.age*.55);
          ink.shadowColor="rgba("+rgb+","+Math.min(1,fade*.55*config.brightness)+")";
          ink.shadowBlur=13;
          ink.beginPath();
          ink.moveTo(endX,endY);
          ink.quadraticCurveTo(x, endY+9*bend, x, y);
          ink.stroke();
        }
        wake=wake.filter(p=>p.age<2.25/config.decay);
      }
    };
  }



  function mount(options={}) {
    const scope=options.scope ?? document.body;
    const toggle=options.toggle;
    const touchRegion=options.touchRegion instanceof Element ? options.touchRegion : null;
    const supplied=options.layer;
    if (supplied && elements.has(supplied)) return elements.get(supplied);
    if (scopes.has(scope)) return scopes.get(scope);
    const layer=supplied ?? document.createElement("div");
    const clsExisted=scope.classList.contains("fx-scope");
    const hadLocal=scope.hasAttribute("data-fx-local");
    const buttonText=toggle?.textContent;
    const buttonPressed=toggle?.getAttribute("aria-pressed");
    const buttonDisabled=toggle?.disabled;
    const buttonTitle=toggle?.getAttribute("title");
    scope.classList.add("fx-scope");
    if (options.placement==="container") scope.setAttribute("data-fx-local","");
    if (!supplied) scope.prepend(layer);
    layer.classList.add("fx-field");
    layer.setAttribute("aria-hidden","true");
    const canvas=document.createElement("canvas");
    canvas.className="fx-gl";
    const texture=document.createElement("canvas");
    texture.className="fx-ink";
    const shimmer=document.createElement("div");
    shimmer.className="fx-shimmer";
    const halo=document.createElement("div");
    halo.className="fx-halo";
    layer.append(canvas,shimmer,texture,halo);
    const config={
      base:color(options.colors?.base,"#04060b"),warm:color(options.colors?.warm,"#ff4213"),
      cool:color(options.colors?.cool,"#09adff"),
      brightness:bounded(options.brightness,1,.1,1.4),
      speed:bounded(options.speed,1,.2,2.2),
      pointerStrength:bounded(options.pointerStrength,1,0,2),
      decay:bounded(options.decay,1.45,.65,4),
      glow:bounded(options.glow,.48,0,1),
      haloSize:bounded(options.haloSize,240,80,480),
      quality:bounded(options.quality,1,.5,1.3),
      resolution:bounded(options.resolution,1080,480,1440),
      gridStrength:bounded(options.gridStrength,1,0,1),
      mobile:options.mobile ?? "auto", storageKey:options.storageKey ?? "",
      renderer:options.renderer ?? "auto",
      scrollResponse:options.scrollResponse!==false,
      labels:{...modeText,...options.labels}
    };
    layer.style.setProperty("--fx-base",config.base.hex);
    layer.style.setProperty("--fx-warm",config.warm.hex);
    layer.style.setProperty("--fx-cool",config.cool.hex);
    layer.style.setProperty("--fx-flow-a",5.5/config.speed+"s");
    layer.style.setProperty("--fx-flow-b",6.8/config.speed+"s");
    layer.style.setProperty("--fx-brightness",String(config.brightness));
    layer.style.setProperty("--fx-halo-size",config.haloSize+"px");
    layer.dataset.halo=config.glow>0?"on":"off";

    const preference=matchMedia("(prefers-reduced-motion: reduce)");
    const coarse=matchMedia("(pointer: coarse)");
    const listeners=new AbortController();
    const events={passive:true,signal:listeners.signal};
    let selection=null;
    try {
      const value=config.storageKey && localStorage.getItem(config.storageKey);
      if (value==="on" || value==="off") selection=value;
    } catch {}
    const defaultEnabled=()=>!preference.matches && !(coarse.matches && config.mobile==="static");
    let enabled=selection===null?defaultEnabled():selection==="on";
    let renderer;
    let fallback;
    let frame=0;
    let time=0;
    let last=0;
    let offset=0;
    let rest=1;
    let contextLost=false;
    let disposed=false;
    let previous=null;
    let touchId=null;
    let knocks=[];
    let glUnavailable=false;
    let currentMode="static";

    function stop() {
      cancelAnimationFrame(frame);
      frame=0;
      last=0;
    }
    function clearPointer() {
      previous=null;
      touchId=null;
      rest=1;
      knocks=[];
      halo.style.opacity="0";
    }
    function ensureRenderer() {
      const allowGL=!contextLost && !glUnavailable && config.renderer!=="canvas"
        && !(coarse.matches && ["canvas","static"].includes(config.mobile));
      if (allowGL && !renderer) {
        try { renderer=fluid(canvas,layer,config,coarse); } catch { renderer=null; }
        if (!renderer) glUnavailable=true;
      }
      if ((!renderer || !allowGL) && !fallback) fallback=fallbackWake(texture,layer,config);
      return allowGL && renderer ? "webgl" : "fallback";
    }
    function sync() {
      if (disposed) return;
      stop();
      const next=enabled?ensureRenderer():selection===null?"static":"off";
      const changed=next!==currentMode;
      currentMode=next;
      layer.dataset.mode=next;
      layer.dataset.paused=String(document.hidden);
      if (toggle) {
        toggle.disabled=false;
        toggle.setAttribute("aria-pressed",String(enabled));
        toggle.textContent=config.labels[next];
        toggle.title=next==="static"?"已启用静态显示，点击可启动此页动效":"";
      }
      if (changed) layer.dispatchEvent(new CustomEvent("opticalfieldchange",{detail:{mode:next},bubbles:true}));
      if (enabled && !document.hidden) frame=requestAnimationFrame(tick);
      else {
        clearPointer();
        fallback?.clear();
        if (!enabled) renderer?.clear();
      }
    }
    function tick(now) {
      frame=0;
      if (!enabled || disposed || document.hidden) return;
      const elapsed=last?now-last:17;
      if (!last || elapsed>=(coarse.matches?31:15)) {
        const dt=Math.min(.045,elapsed/1000);
        last=now;
        time+=dt*config.speed;
        rest+=dt;
        halo.style.opacity=String(config.glow*Math.max(0,1-rest/.72)**1.6);
        if (config.scrollResponse) offset+=(window.scrollY/780-offset)*Math.min(1,dt*6);
        const marks=knocks.splice(0,MAX_SPLATS);
        try {
          if (currentMode==="webgl") renderer.draw(dt*config.speed,time,offset,marks);
          else fallback?.draw(dt*config.speed,time,marks);
        } catch {
          renderer?.destroy();
          renderer=null;
          glUnavailable=true;
          sync();
          return;
        }
      }
      frame=requestAnimationFrame(tick);
    }
    function input(event) {
      if (!enabled || document.hidden) return;
      const touch=event.pointerType==="touch";
      if (touch && event.type==="pointermove" && event.pointerId!==touchId) return;
      const bounds=layer.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const cursorX=event.clientX-bounds.left, cursorY=event.clientY-bounds.top;
      if (cursorX<0 || cursorY<0 || cursorX>bounds.width || cursorY>bounds.height) { previous=null; return; }
      const x=cursorX/bounds.width, y=1-cursorY/bounds.height;
      const start=previous ?? {x,y};
      const dx=x-start.x, dy=y-start.y;
      const distance=Math.hypot(dx*bounds.width,dy*bounds.height);
      if (config.pointerStrength>0 && (!previous || distance>3 || event.type==="pointerdown")) {
        const count=Math.min(4,Math.max(1,Math.ceil(distance/45)));
        const amount=Math.min(.95,.34+distance/145);
        for(let i=1;i<=count;i++) {
          const toX=start.x+dx*i/count;
          knocks.push({x:toX,y:start.y+dy*i/count,dx:clamp(dx/count,-.049,.049),
            dy:clamp(dy/count,-.049,.049),amount,color:clamp((toX-.24)*1.86,.06,.98)});
        }
        if (knocks.length>MAX_SPLATS) knocks=knocks.slice(-MAX_SPLATS);
      }
      if (config.glow>0) {
        layer.style.setProperty("--fx-px",cursorX+"px");
        layer.style.setProperty("--fx-py",cursorY+"px");
        layer.style.setProperty("--fx-tracking",x>.52?config.cool.hex:config.warm.hex);
        rest=0;
      }
      previous=touch && event.pointerId!==touchId?null:{x,y};
    }
    function startTouch(event) {
      if (event.pointerType!=="touch" || !event.isPrimary || !enabled) return;
      previous=null;
      if (touchRegion?.contains(event.target) && !event.target.closest("a, button, input, textarea, select")) {
        touchId=event.pointerId;
      }
      input(event);
    }
    function endTouch(event) {
      if (event.pointerId!==touchId) return;
      touchId=null;
      previous=null;
    }
    function setEnabled(next,{remember=true}={}) {
      if (disposed) return;
      enabled=Boolean(next);
      selection=enabled?"on":"off";
      if (remember && config.storageKey) {
        try { localStorage.setItem(config.storageKey,selection); } catch {}
      }
      sync();
    }
    function resetPreference() {
      selection=null;
      enabled=defaultEnabled();
      if (config.storageKey) {
        try { localStorage.removeItem(config.storageKey); } catch {}
      }
      sync();
    }
    function restoreAttribute(element, name, value) {
      if (value===null) element.removeAttribute(name);
      else element.setAttribute(name,value);
    }
    function destroy() {
      if (disposed) return;
      disposed=true;
      stop();
      listeners.abort();
      renderer?.destroy();
      renderer=null;
      fallback?.clear();
      layer.dataset.mode="off";
      currentMode="off";
      layer.dispatchEvent(new CustomEvent("opticalfieldchange",{detail:{mode:"off"},bubbles:true}));
      for(const child of [canvas,texture,shimmer,halo]) child.remove();
      if (!supplied) layer.remove();
      if (!clsExisted) scope.classList.remove("fx-scope");
      if (!hadLocal && options.placement==="container") scope.removeAttribute("data-fx-local");
      if (toggle) {
        toggle.disabled=buttonDisabled;
        toggle.textContent=buttonText;
        restoreAttribute(toggle,"aria-pressed",buttonPressed);
        restoreAttribute(toggle,"title",buttonTitle);
      }
      elements.delete(layer);
      scopes.delete(scope);
    }

    toggle?.addEventListener("click",()=>setEnabled(!enabled),events);
    preference.addEventListener("change",resetPreference,events);
    coarse.addEventListener("change",()=>{ if (selection===null) enabled=defaultEnabled(); sync(); },events);
    document.addEventListener("visibilitychange",sync,events);
    window.addEventListener("pagehide",stop,events);
    window.addEventListener("pageshow",sync,events);
    const inputRoot=options.placement==="container"?scope:window;
    inputRoot.addEventListener("pointermove",input,events);
    inputRoot.addEventListener("pointerdown",startTouch,events);
    inputRoot.addEventListener("pointerup",endTouch,events);
    inputRoot.addEventListener("pointercancel",endTouch,events);
    (options.placement==="container"?scope:document.documentElement).addEventListener("pointerleave",()=>{previous=null;},events);
    window.addEventListener("resize",()=>{previous=null;},events);
    canvas.addEventListener("webglcontextlost",event=>{
      event.preventDefault();
      stop();
      renderer=null;
      contextLost=true;
      sync();
    },events);
    canvas.addEventListener("webglcontextrestored",()=>{
      contextLost=false;
      glUnavailable=false;
      sync();
    },events);
    const api={layer,get mode(){return currentMode;},setEnabled,resetPreference,destroy};
    elements.set(layer,api);
    scopes.set(scope,api);
    sync();
    return api;
  }

  window.OpticalField=Object.freeze({mount,version:REVISION});
})();
