/**
 * The general model (the Ollama slot beside the llama.cpp coder), shared by the main process and the renderer.
 * Strata Photo picks the same tag (strata-photo/electron/agent/providers/ollama.ts) so both apps reuse one
 * resident runner: two different tags of the same model would load twice and not fit beside each other.
 *
 * On Apple Silicon with the memory for it, the MLX build (Ollama's MLX runner, nvfp4 weights) generates about
 * 30 % faster than the GGUF one on an M5 Max (57-71 against 48-53 tok/s on the same Resolve tool tasks,
 * 2026-10-15), at the cost of a larger footprint: 17 GB resident at 32 K context once loaded, growing to 28 GB over a long tool session, against 17.5 GB. A 32 GB Mac
 * keeps the GGUF build; MLX does not exist off Apple Silicon.
 */
export const GENERAL_MODEL_GGUF = 'qwen3.8:27b';
export const GENERAL_MODEL_MLX = 'qwen3.8:27b-mlx';
/** Unified memory below this keeps the GGUF build (scripts/mac/setup.sh pulls by the same rule). */
export const MLX_MIN_MEMORY_BYTES = 40 * 1024 ** 3;

/** `memBytes` unknown (the renderer): a Mac is assumed to run MLX, and the installed-model fallback corrects it. */
export const defaultGeneralModel = (platform: string, memBytes?: number): string =>
  platform === 'darwin' && (memBytes === undefined || memBytes >= MLX_MIN_MEMORY_BYTES) ? GENERAL_MODEL_MLX : GENERAL_MODEL_GGUF;
