/// <reference types="vite/client" />

import { createRoot } from 'react-dom/client';
import analogJson from '../../../examples/v1-analog.json?raw';
import exampleJson from '../../../examples/v1-system.json?raw';
import type { Project } from '../../model/v1/types';
import { createProjectStore } from '../../state/v1/project-store';
import { parseProjectJson } from '../../storage/v1/project-json';
import { Workbench } from './workbench';
import SpectrumWorker from '../../engine/v1/spectrum.worker?worker&inline';
import './workbench.css';

const loadExample = () => parseProjectJson(exampleJson);
const newProject = (): Project => ({
  id: 'untitled', name: '未命名工程', rootModuleDefinitionId: 'system',
  componentDefinitions: [],
  moduleDefinitions: [{ id: 'system', name: '系统', kind: 'module', ports: [], instances: [] }],
});

const store = createProjectStore(loadExample(), () => new SpectrumWorker());
window.addEventListener('pagehide', () => store.spectrum.cancel());
createRoot(document.getElementById('root')!).render(
  <Workbench store={store} loadExample={loadExample} loadAnalog={() => parseProjectJson(analogJson)} newProject={newProject} />,
);
