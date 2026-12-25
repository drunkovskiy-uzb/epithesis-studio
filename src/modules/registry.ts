import type { ModuleInfo } from './types';

/** All modules known to the app. Only `ready` ones have a workflow yet. */
export const MODULES: ModuleInfo[] = [
  { id: 'ear', label: 'Ear', status: 'ready', summary: 'Auricular epithesis from the mirrored healthy ear.' },
  { id: 'nose', label: 'Nose', status: 'planned', summary: 'Runs on the shared workflow (preview). Planned: nose library with nostrils, fitted by photo.' },
  { id: 'orbit', label: 'Orbit', status: 'planned', summary: 'Runs on the shared workflow (preview).' },
  { id: 'texture', label: 'Skin texture', status: 'planned', summary: 'Skin relief from uploaded samples with age control.' },
  { id: 'mold', label: 'Mould', status: 'planned', summary: 'Casting mould generated from the finished prosthesis.' },
];
