
(() => {
  const field = OpticalField.mount({
    layer:document.querySelector("[data-motion-field]"),
    toggle:document.querySelector("[data-motion-toggle]"),
    colors:{base:"#101b22",warm:"#eeb263",cool:"#48d9ba"},
    gridStrength:0.12, brightness:.72, speed:.78, pointerStrength:1.10, glow:.38, haloSize:265,
    decay:1.20, mobile:"auto", touchRegion:document.querySelector("[data-touch-flow]"),
    storageKey:"tide-field.mobile-motion.v1"
  });
  CardLight.mount({field,color:"#82e2c3"});
})();
