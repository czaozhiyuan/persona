import type { Project } from '../../model/v1/types';
import type { SpectrumProgress, SpectrumRequest, SpectrumRun } from './spectrum-device';

export type SpectrumJob = { taskId: number; revision: number; modelVersion: string };
export type SpectrumCommand = { job: SpectrumJob; project: Project; request: SpectrumRequest };
export type SpectrumReply = { job: SpectrumJob } & (
  | { status: 'running'; progress?: SpectrumProgress }
  | { status: 'done'; result: SpectrumRun }
  | { status: 'failed'; reason: string }
);
