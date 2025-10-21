const getWasmInlined = async (info) => {
  return import('../wasm.mjs').then((wasm) => wasm.default(info));
};

export { getWasmInlined as g };
