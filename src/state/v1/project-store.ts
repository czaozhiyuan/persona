import { freezeData } from '../../model/v1/freeze-data';
import { resolveHierarchy } from '../../engine/v1/hierarchy';
import type { InstancePath, Project } from '../../model/v1/types';
import { projectErrorMessage, validateProjectSnapshot } from '../../storage/v1/project-json';
import { createSpectrumJobs, type SpectrumWorkerFactory } from './spectrum-jobs';

type View = 'topology' | 'physical';

type Selection = Readonly<{
  view: View;
  modulePath: InstancePath;
  instancePath?: InstancePath;
  instancePaths?: readonly InstancePath[];
  linkId?: string;
}>;

export function selectionPaths(selection: Selection): readonly InstancePath[] {
  return selection.instancePaths ?? (selection.instancePath ? [selection.instancePath] : []);
}

export type ProjectStoreSnapshot = Readonly<{
  project: Project;
  selection: Selection;
  canUndo: boolean;
  canRedo: boolean;
}>;

type EditResult = { ok: true } | { ok: false; message: string };
type Listener = () => void;

function prepareProject(project: Project): Project {
  validateProjectSnapshot(project);
  return freezeData(structuredClone(project));
}

function samePath(a: InstancePath, b: InstancePath): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

const initialSelection: Selection = freezeData({ view: 'topology', modulePath: [] });

export function createProjectStore(initialProject: Project, makeSpectrumWorker?: SpectrumWorkerFactory) {
  const undoStack: Project[] = [];
  const redoStack: Project[] = [];
  const listeners = new Set<Listener>();
  let snapshot: ProjectStoreSnapshot = Object.freeze({
    project: prepareProject(initialProject), selection: initialSelection, canUndo: false, canRedo: false,
  });
  let hierarchy = resolveHierarchy(snapshot.project);
  const spectrum = createSpectrumJobs(() => snapshot.project, makeSpectrumWorker);
  let latestCommit: Project | undefined;

  function publish(project: Project, selection: Selection) {
    if (snapshot.project !== project) spectrum.invalidate();
    snapshot = Object.freeze({
      project, selection: freezeData(selection), canUndo: undoStack.length > 0, canRedo: redoStack.length > 0,
    });
    for (const listener of listeners) listener();
  }

  function objectSelection(paths: readonly InstancePath[]): Pick<Selection, 'instancePath' | 'instancePaths'> {
    const unique = new Map(paths.filter(path => hierarchy.resolveInstance(path)).map(path => [JSON.stringify(path), [...path]]));
    const objects = [...unique.values()];
    if (objects.length < 2) return { instancePath: objects[0] };
    return { instancePath: undefined, instancePaths: objects };
  }

  function reconcile(project: Project): Selection {
    const { instancePath, instancePaths, ...selection } = snapshot.selection;
    let { modulePath, linkId } = selection;
    while (hierarchy.resolveInstance(modulePath)?.definition.kind !== 'module') modulePath = modulePath.slice(0, -1);
    if (linkId !== undefined && !project.namedLinks?.some(link => link.id === linkId)) linkId = undefined;
    return { ...selection, modulePath, ...objectSelection(instancePaths ?? (instancePath ? [instancePath] : [])), linkId };
  }

  function changeProject(project: Project, resetSelection = false) {
    hierarchy = resolveHierarchy(project);
    publish(project, resetSelection ? initialSelection : reconcile(project));
  }

  function applyEdit(edit: (draft: Project) => Project, extend: boolean): EditResult {
    let project: Project;
    try {
      project = prepareProject(edit(structuredClone(snapshot.project)));
    } catch (error) {
      return { ok: false, message: projectErrorMessage(error, snapshot.project) };
    }
    if (!extend) undoStack.push(snapshot.project);
    redoStack.length = 0;
    latestCommit = project;
    changeProject(project);
    return { ok: true };
  }

  function commit(edit: (draft: Project) => Project) {
    return applyEdit(edit, false);
  }

  function extendCommit(expected: Project, edit: (draft: Project) => Project) {
    // A deferred measurement belongs only to the edit that produced its DOM.
    if (latestCommit === expected) return applyEdit(edit, true);
  }

  function replaceProject(candidate: Project): EditResult {
    let project: Project;
    try {
      project = prepareProject(candidate);
    } catch (error) {
      return { ok: false, message: projectErrorMessage(error, snapshot.project) };
    }
    undoStack.length = 0;
    redoStack.length = 0;
    latestCommit = undefined;
    changeProject(project, true);
    return { ok: true };
  }

  function undo() {
    const previous = undoStack.pop();
    if (!previous) return;
    latestCommit = undefined;
    redoStack.push(snapshot.project);
    changeProject(previous);
  }

  function redo() {
    const next = redoStack.pop();
    if (!next) return;
    latestCommit = undefined;
    undoStack.push(snapshot.project);
    changeProject(next);
  }

  function setView(view: View) {
    if (snapshot.selection.view !== view) publish(snapshot.project, { ...snapshot.selection, view });
  }

  function selectModule(path: InstancePath) {
    if (hierarchy.resolveInstance(path)?.definition.kind !== 'module' || samePath(path, snapshot.selection.modulePath)) return;
    const { instancePaths, ...selection } = snapshot.selection;
    publish(snapshot.project, { ...selection, modulePath: [...path], instancePath: undefined });
  }

  function selectInstances(paths: readonly InstancePath[]) {
    const { instancePaths, ...selection } = snapshot.selection;
    publish(snapshot.project, { ...selection, ...objectSelection(paths) });
  }

  function selectInstance(path?: InstancePath) {
    if (path && !hierarchy.resolveInstance(path)) return;
    selectInstances(path ? [path] : []);
  }

  function selectLink(linkId?: string) {
    if (linkId !== undefined && !snapshot.project.namedLinks?.some(link => link.id === linkId)) return;
    publish(snapshot.project, { ...snapshot.selection, linkId });
  }

  return {
    spectrum,
    getSnapshot: () => snapshot,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    commit, extendCommit, replaceProject, undo, redo, setView, selectModule, selectInstance, selectInstances, selectLink,
    resolveInstance: (path: InstancePath) => hierarchy.resolveInstance(path),
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;
