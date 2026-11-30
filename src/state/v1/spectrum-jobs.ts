import type { Project } from '../../model/v1/types';
import { analysisInputs } from '../../engine/v1/analysis-parameters';
import { spectrumCatalogVersion, spectrumLimits, type SpectrumRequest } from '../../engine/v1/spectrum-device';
import type { SpectrumCommand, SpectrumJob, SpectrumReply } from '../../engine/v1/spectrum-protocol';

export type SpectrumWorkerFactory = () => Pick<Worker,'postMessage'|'terminate'|'onmessage'|'onerror'|'onmessageerror'>;
type Cancelled = { status:'cancelled'; job:SpectrumJob };
type Terminal = Exclude<SpectrumReply,{status:'running'}> | Cancelled;
type State = SpectrumReply | Cancelled | {status:'idle'};

/** Owns only transient run state. The project store invalidates it on every project replacement or edit. */
export function createSpectrumJobs(readProject: () => Project, makeWorker?: SpectrumWorkerFactory) {
  let revision = 0, nextTask = 0, state: State = {status:'idle'};
  let stop: (() => void) | undefined;
  function run(request: SpectrumRequest, modelVersion = spectrumCatalogVersion): Promise<Terminal> {
    stop?.();
    const job = {taskId:++nextTask,revision,modelVersion};
    state = {status:'running',job};
    return new Promise(resolve => {
      let worker: ReturnType<SpectrumWorkerFactory> | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
      let active = true;
      function finish(message: Terminal) {
        if (!active) return;
        active = false;
        stop = undefined;
        clearTimeout(timeout);
        if (worker) { worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null; worker.terminate(); }
        state = message;
        resolve(message);
      }
      stop = () => finish({job,status:'cancelled'});
      try {
        const {maxRunMs} = spectrumLimits(request);
        if (!makeWorker) throw Error('当前环境未提供频谱 Worker。');
        worker = makeWorker();
        worker.onmessage = ({data}: MessageEvent<SpectrumReply>) => {
          if (!active || data.job.taskId !== job.taskId || data.job.revision !== revision || data.job.modelVersion !== modelVersion) return;
          if (data.status === 'running') state = data;
          else finish(data);
        };
        worker.onerror = event => finish({job,status:'failed',reason:event.message || '频谱 Worker 执行失败。'});
        worker.onmessageerror = () => finish({job,status:'failed',reason:'频谱 Worker 消息无法读取。'});
        timeout = setTimeout(() => finish({job,status:'failed',reason:'频谱任务超过运行时间预算。'}),maxRunMs);
        worker.postMessage({job,request,project:analysisInputs(readProject())} satisfies SpectrumCommand);
      } catch (error) { finish({job,status:'failed',reason:error instanceof Error ? error.message : String(error)}); }
    });
  }
  return { run, getSnapshot: (): State => state, cancel: () => stop?.(),
    invalidate() { stop?.(); revision++; state = {status:'idle'}; } };
}
