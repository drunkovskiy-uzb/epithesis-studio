import wasmUrl from 'manifold-3d/manifold.wasm?url';
import './styles.css';
import { initCSG } from './core/prosthesis/csg';
import { App } from './app/App';

const root = document.getElementById('app')!;
const app = new App(root);
// handle for automated end-to-end tests and console debugging
(window as any).__epi = app;
initCSG(wasmUrl).catch((e) => app.toast(`Geometry kernel failed to load: ${e.message ?? e}`, 'error'));
