import type { ComponentDefinition, EndpointRef, ModuleDefinition, Project } from '../../../src/model/v1/types';
import { builtInDefinitions } from '../../../src/library/v1/built-in';

const fixed = (value: number) => ({kind:'fixed' as const,value});
const port = (instanceId: string, portId: string) => ({instanceId,portId});
const optical = (id: string) => ({id,type:'OPTICAL' as const,direction:'out' as const});
export const modulatorPins: EndpointRef[] = [
  {instancePath:['card'],portId:'empty'}, {instancePath:['card'],portId:'field'},
  {instancePath:['card','inner','mod'],portId:'OPT_OUT'}, {instancePath:['card'],portId:'reference'},
];
export function nestedModulator(): Project {
  const inner: ModuleDefinition = {kind:'module',id:'inner',name:'PM',ports:[optical('field')],
    portMappings:[{portId:'field',target:port('mod','OPT_OUT')}], instances:[
      {id:'laser',name:'CW',definitionId:'library-laser',parameterOverrides:{power:fixed(0)}},
      {id:'tone',name:'RF',definitionId:'library-rf-tones',parameterOverrides:{tone1Frequency:fixed(1),tone1Power:fixed(18.6453810604)}},
      {id:'mod',name:'PM',definitionId:'library-pm',parameterOverrides:{intrinsicLoss:fixed(0),sidebandOrder:fixed(2)}}],
    connections:[{id:'light',from:port('laser','OPT_OUT'),to:port('mod','OPT_IN')},
      {id:'drive',from:port('tone','RF_OUT'),to:port('mod','RF_IN')}]};
  const card: ModuleDefinition = {kind:'module',id:'board',name:'Card',ports:['empty','field','reference'].map(optical),
    instances:[{id:'empty',name:'Unconnected',definitionId:'library-pm'},
      {id:'inner',name:'Nested PM',definitionId:'inner'},
      {id:'reference',name:'CW',definitionId:'library-laser',parameterOverrides:{power:fixed(0)}}],
    portMappings:[{portId:'empty',target:port('empty','OPT_OUT')},{portId:'field',target:port('inner','field')},
      {portId:'reference',target:port('reference','OPT_OUT')}]};
  return {id:'nested-pm',name:'Mapped PM',rootModuleDefinitionId:'root',
    componentDefinitions:builtInDefinitions.filter(d=>['library-pm','library-laser','library-rf-tones'].includes(d.id)) as ComponentDefinition[],
    moduleDefinitions:[{kind:'module',id:'root',name:'Root',ports:[],instances:[{id:'card',name:'Card',definitionId:'board'}]},card,inner],
    analyses:[{id:'order',name:'PM order',modelId:'modulator-field',modelVersion:'1',
      observations:modulatorPins.map(endpoint=>({metricId:'field-power',target:{kind:'port',endpoint}})),
      scanParameters:[{instancePath:['card','inner','mod'],parameterId:'sidebandOrder'}],
      figure:{axis:'parameter',grid:'list',list:'2, 28',start:'2',stop:'28',spacing:'2',scale:'linear',auto:false,hiddenMetrics:[]}}]};
}
