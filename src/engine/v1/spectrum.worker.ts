import { spectrumCatalogVersion, spectrumDeviceModels } from './spectrum-device';
import type { SpectrumCommand, SpectrumReply } from './spectrum-protocol';
import { runSpectrumGraph } from './spectrum-run';

const reply = (message: SpectrumReply) => self.postMessage(message);
self.onmessage = ({data}: MessageEvent<SpectrumCommand>) => {
  const {job,project,request} = data;
  try {
    if (job.modelVersion !== spectrumCatalogVersion) throw Error('Worker 不支持此频谱模型目录版本：' + job.modelVersion);
    const result = runSpectrumGraph(project,request,spectrumDeviceModels,progress => reply({job,status:'running',progress}));
    reply({job,status:'done',result});
  } catch (error) { reply({job,status:'failed',reason:error instanceof Error ? error.message : String(error)}); }
};
