import {afterEach,describe,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {statSync} from 'node:fs';
import {mkdtemp,mkdir,writeFile,appendFile,rename,rm,truncate,unlink} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
const streamGate=vi.hoisted(()=>({pauseNext:false,entered:false,release:undefined as undefined|(()=>void),reads:0}));
const watchGate=vi.hoisted(()=>({
  dropDirectoryEvents:false,
  dropFileEvents:false,
  emulateHealthyWatcherOnHostEnospc:false,
  forceWatchError:undefined as string|undefined,
  fileWatchCount:0,
  fileWatcherCloses:0,
  dirWatchCount:0,
  dirWatcherCloses:0,
  watchFileCount:0,
  unwatchFileCount:0,
  activeWatchFilePaths:new Set<string>(),
  lastFileWatcher:undefined as EventEmitter|undefined,
  lastDirWatcher:undefined as EventEmitter|undefined,
  lastFileWatchOpts:undefined as unknown,
  lastFileWatchCb:undefined as undefined|((eventType:'rename'|'change',changedFile:string|Buffer|null)=>void),
}));
vi.mock('node:fs',async original=>{
  const actual=await original<typeof import('node:fs')>();
  const makeWatchError=(code:string,target:string)=>{
    const err=new Error(`${code}: simulated watch failure, watch '${target}'`) as NodeJS.ErrnoException;
    err.code=code;
    return err;
  };
  const createStatBackedWatcher=(target:string,isDir:boolean,listener?:(eventType:'rename'|'change',file:string)=>void)=>{
    const emitter=new EventEmitter() as ReturnType<typeof actual.watch>;
    const watchCb=(curr:any,prev:any)=>{
      if(curr.ctimeMs===prev.ctimeMs&&curr.mtimeMs===prev.mtimeMs&&curr.size===prev.size&&curr.ino===prev.ino&&curr.nlink===prev.nlink)return;
      const eventType: 'rename'|'change'=(!isDir&&(curr.ino!==prev.ino||curr.nlink!==prev.nlink))?'rename':'change';
      listener?.(eventType,path.basename(target));
    };
    actual.watchFile(target,{persistent:false,interval:25},watchCb);
    emitter.close=()=>{actual.unwatchFile(target,watchCb);};
    emitter.ref=()=>emitter;
    emitter.unref=()=>emitter;
    return emitter;
  };
  return {
    ...actual,
    watch:((filename:Parameters<typeof actual.watch>[0],options?:any,listener?:any)=>{
      const cb=typeof options==='function'?options:listener;
      const opts=typeof options==='function'?undefined:options;
      const target=String(filename);
      const isTranscriptFile=target.endsWith('transcript_full.jsonl');
      if(isTranscriptFile){
        watchGate.fileWatchCount++;
        watchGate.lastFileWatchOpts=opts;
      }else{
        watchGate.dirWatchCount++;
      }
      if(watchGate.forceWatchError){
        throw makeWatchError(watchGate.forceWatchError,target);
      }
      const wrapped=cb
        ?(eventType:'rename'|'change',changedFile:string|Buffer|null)=>{
            if(!isTranscriptFile&&watchGate.dropDirectoryEvents)return;
            if(isTranscriptFile&&watchGate.dropFileEvents)return;
            (cb as any)(eventType,changedFile);
          }
        :undefined;
      if(isTranscriptFile&&cb){
        watchGate.lastFileWatchCb=(eventType,changedFile)=>(cb as any)(eventType,changedFile);
      }
      let watcher:ReturnType<typeof actual.watch>;
      try{
        watcher=opts!==undefined
          ?actual.watch(filename,opts,wrapped as any)
          :actual.watch(filename,wrapped as any);
      }catch(err:any){
        if(watchGate.emulateHealthyWatcherOnHostEnospc&&(err?.code==='ENOSPC'||err?.code==='EMFILE')){
          watcher=createStatBackedWatcher(target,!isTranscriptFile,wrapped as any);
        }else{
          throw err;
        }
      }
      if(isTranscriptFile)watchGate.lastFileWatcher=watcher;
      else watchGate.lastDirWatcher=watcher;
      const origClose=watcher.close.bind(watcher);
      let closed=false;
      watcher.close=()=>{
        if(!closed){
          closed=true;
          if(isTranscriptFile)watchGate.fileWatcherCloses++;
          else watchGate.dirWatcherCloses++;
        }
        return origClose();
      };
      return watcher;
    }) as typeof actual.watch,
    watchFile:((filename:Parameters<typeof actual.watchFile>[0],options?:any,listener?:any)=>{
      watchGate.watchFileCount++;
      watchGate.activeWatchFilePaths.add(String(filename));
      return actual.watchFile(filename,options,listener);
    }) as typeof actual.watchFile,
    unwatchFile:((filename:Parameters<typeof actual.unwatchFile>[0],listener?:any)=>{
      watchGate.unwatchFileCount++;
      watchGate.activeWatchFilePaths.delete(String(filename));
      return actual.unwatchFile(filename,listener);
    }) as typeof actual.unwatchFile,
    createReadStream:(...args:Parameters<typeof actual.createReadStream>)=>{
      const stream=actual.createReadStream(...args);
      streamGate.reads++;
      if(!streamGate.pauseNext)return stream;
      streamGate.pauseNext=false;
      return(async function*(){
        streamGate.entered=true;
        await new Promise<void>(resolve=>{streamGate.release=resolve;});
        yield* stream;
      })();
    },
  };
});
import {AgyTranscriptBridge,agyTranscriptFile} from '../../src/agent/agy-transcript-bridge.js';
const roots:string[]=[],bridges:AgyTranscriptBridge[]=[];
afterEach(async()=>{
  watchGate.dropDirectoryEvents=false;
  watchGate.dropFileEvents=false;
  watchGate.emulateHealthyWatcherOnHostEnospc=false;
  watchGate.forceWatchError=undefined;
  watchGate.lastFileWatcher=undefined;
  watchGate.lastDirWatcher=undefined;
  watchGate.lastFileWatchCb=undefined;
  watchGate.activeWatchFilePaths.clear();
  streamGate.pauseNext=false;
  streamGate.entered=false;
  streamGate.release?.();
  streamGate.release=undefined;
  for(const b of bridges.splice(0))b.close();
  for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});
});
const row=(step_index:number,content='reply',status='DONE')=>JSON.stringify({step_index,type:'PLANNER_RESPONSE',status,content})+'\n';
const waitOpts={timeout:5000,interval:50};
describe('AG native transcript event bridge',()=>{
 it('baselines restored history, reads only new complete steps and does not replay after rotation',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-native-'));roots.push(home);const file=agyTranscriptFile(home,'known')!;await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0));const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);await b.start();expect(cb).not.toHaveBeenCalled();
   await appendFile(file,row(1));await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);expect(cb.mock.calls[0][0].step_index).toBe(1);
   await rename(file,file+'.old');await writeFile(file,row(0)+row(1));await b.flush();expect(cb).toHaveBeenCalledTimes(1);
   const bytes=Buffer.from(row(2,'summary 😀'));const split=bytes.indexOf(Buffer.from('😀'))+2;await appendFile(file,bytes.subarray(0,split));await b.flush();expect(cb).toHaveBeenCalledTimes(1);
   await appendFile(file,bytes.subarray(split));await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);expect(cb.mock.calls[1][0].content).toBe('summary 😀');
   b.close();await appendFile(file,row(3,'new assignment'));await b.resume();expect(cb).toHaveBeenCalledTimes(3);expect(cb.mock.calls[2][0].content).toBe('new assignment');
 });
 it('serializes slow baseline reads against automatic catch-up and delivers concurrent appends once after baseline',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-native-'));roots.push(home);
   const file1=agyTranscriptFile(home,'slow-baseline-idle')!;await mkdir(path.dirname(file1),{recursive:true});
   await writeFile(file1,row(0,'restored private history'));
   streamGate.pauseNext=true;streamGate.entered=false;streamGate.release=undefined;streamGate.reads=0;
   const cb1=vi.fn(),b1=new AgyTranscriptBridge(file1,cb1);bridges.push(b1);
   const starting1=b1.start();
   await vi.waitFor(()=>expect(streamGate.entered).toBe(true),waitOpts);
   await new Promise(r=>setTimeout(r,160));
   expect(cb1).not.toHaveBeenCalled();expect(streamGate.reads).toBe(1);
   streamGate.release?.();await starting1;
   expect(cb1).not.toHaveBeenCalled();expect(streamGate.reads).toBe(1);

   const file2=agyTranscriptFile(home,'slow-baseline-append')!;await mkdir(path.dirname(file2),{recursive:true});
   await writeFile(file2,row(0,'restored baseline'));
   streamGate.pauseNext=true;streamGate.entered=false;streamGate.release=undefined;streamGate.reads=0;
   const cb2=vi.fn(),b2=new AgyTranscriptBridge(file2,cb2);bridges.push(b2);
   const starting2=b2.start();
   await vi.waitFor(()=>expect(streamGate.entered).toBe(true),waitOpts);
   await appendFile(file2,row(1,'live turn during slow baseline'));
   await new Promise(r=>setTimeout(r,160));
   expect(cb2).not.toHaveBeenCalled();
   streamGate.release?.();await starting2;
   await vi.waitFor(()=>expect(cb2).toHaveBeenCalledTimes(1),waitOpts);
   expect(cb2.mock.calls[0][0]).toMatchObject({step_index:1,content:'live turn during slow baseline'});
   await new Promise(r=>setTimeout(r,100));expect(cb2).toHaveBeenCalledTimes(1);
 });
 it('watches late directory creation without polling and closes all observers',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-native-'));roots.push(home);const file=agyTranscriptFile(home,'new-owner')!;
   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);await b.start();
   await mkdir(path.dirname(file),{recursive:true});await writeFile(file,row(0));await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   await appendFile(file,row(1));await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   b.close();await appendFile(file,row(2));await new Promise(r=>setTimeout(r,100));expect(cb).toHaveBeenCalledTimes(2);
   expect(agyTranscriptFile(home,'../other')).toBeUndefined();expect(agyTranscriptFile('relative','id')).toBeUndefined();
 });
 it('reattaches after the watched logs directory is replaced, including later appends',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-native-'));roots.push(home);
   const file=agyTranscriptFile(home,'rotated-directory')!;await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0));const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);await b.start();
   await rename(path.dirname(file),path.dirname(file)+'.old');
   await mkdir(path.dirname(file));await writeFile(file,row(1));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   await appendFile(file,row(2));await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   expect(cb.mock.calls.map(([r])=>r.step_index)).toEqual([1,2]);
 });
 it('delivers consecutive appends, file rotation, close and resume via non-recursive file watcher when directory FSEvents are silent',async()=>{
   watchGate.emulateHealthyWatcherOnHostEnospc=true;
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-native-'));roots.push(home);
   const file=agyTranscriptFile(home,'fsevents-silent')!;
   const baseFileWatches=watchGate.fileWatchCount;
   const baseFileCloses=watchGate.fileWatcherCloses;
   const baseDirWatches=watchGate.dirWatchCount;
   const baseDirCloses=watchGate.dirWatcherCloses;

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start();

   // Create directory and initial file, then silence all directory watcher callbacks
   // to simulate overloaded macOS fseventsd dropping/delaying subsequent directory events.
   await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0,'initial'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);
   expect(watchGate.lastFileWatchOpts).toEqual({persistent:false});

   watchGate.dropDirectoryEvents=true;

   // Three consecutive rapid appends must still arrive via direct file vnode watcher.
   await appendFile(file,row(1,'append-1'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   await appendFile(file,row(2,'append-2'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(3),waitOpts);
   await appendFile(file,row(3,'append-3'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(4),waitOpts);
   expect(cb.mock.calls.map(([r])=>r.content)).toEqual(['initial','append-1','append-2','append-3']);

   // Rotate the file while directory events remain silent; old fileWatcher must close
   // and rebind to the new inode so subsequent appends also fire without directory events.
   await rename(file,file+'.rotated');
   await writeFile(file,row(0,'initial')+row(1,'append-1')+row(4,'after-rotation'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(5),waitOpts);
   expect(cb.mock.calls[4][0]).toMatchObject({step_index:4,content:'after-rotation'});
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBeGreaterThanOrEqual(1);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(2);

   await appendFile(file,row(5,'post-rotation-append'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(6),waitOpts);
   expect(cb.mock.calls[5][0]).toMatchObject({step_index:5,content:'post-rotation-append'});

   // close() must release both directory and file watchers; resume() must re-arm fileWatcher.
   b.close();
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(watchGate.fileWatchCount-baseFileWatches);
   expect(watchGate.dirWatcherCloses-baseDirCloses).toBe(watchGate.dirWatchCount-baseDirWatches);
   await appendFile(file,row(6,'while-closed'));
   await new Promise(r=>setTimeout(r,120));
   expect(cb).toHaveBeenCalledTimes(6);

   await b.resume();
   expect(cb).toHaveBeenCalledTimes(7);
   expect(cb.mock.calls[6][0]).toMatchObject({step_index:6,content:'while-closed'});

   await appendFile(file,row(7,'after-resume'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(8),waitOpts);
   expect(cb.mock.calls[7][0]).toMatchObject({step_index:7,content:'after-resume'});
 });

 it('discovers a late-created transcript file and binds fileWatcher even when directory FSEvents are silent before start',async()=>{
   watchGate.emulateHealthyWatcherOnHostEnospc=true;
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-late-silent-'));roots.push(home);
   const file=agyTranscriptFile(home,'fsevents-silent-before-start')!;
   const baseFileWatches=watchGate.fileWatchCount;
   const baseFileCloses=watchGate.fileWatcherCloses;

   watchGate.dropDirectoryEvents=true;
   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start();

   await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0,'late-initial'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   expect(cb.mock.calls[0][0]).toMatchObject({step_index:0,content:'late-initial'});
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);

   await appendFile(file,row(1,'late-append'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   expect(cb.mock.calls[1][0]).toMatchObject({step_index:1,content:'late-append'});

   b.close();
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(watchGate.fileWatchCount-baseFileWatches);
   await appendFile(file,row(2,'after-close'));
   await new Promise(r=>setTimeout(r,200));
   expect(cb).toHaveBeenCalledTimes(2);
 });

 it('tracks latestStepUsage across baseline and live rows and clears it on compaction checkpoints',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-usage-bridge-'));roots.push(home);
   const file=agyTranscriptFile(home,'usage-bridge')!;await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,[
     JSON.stringify({step_index:2748,type:'CHECKPOINT',source:'SYSTEM',status:'DONE',content:'# Resuming from a compaction\nsummary'}),
     JSON.stringify({step_index:2835,type:'PLANNER_RESPONSE',status:'DONE',content:'post-compaction',input_tokens:3324,cache_read_tokens:209320,output_tokens:180}),
   ].join('\n')+'\n');

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(cb).not.toHaveBeenCalled();
   expect(b.latestStepUsage).toEqual({stepIndex:2835,input_tokens:3324,cache_read_tokens:209320,output_tokens:180});

   // Live compaction clears latestStepUsage until a subsequent PLANNER_RESPONSE arrives.
   await appendFile(file,JSON.stringify({step_index:2836,type:'CHECKPOINT',source:'SYSTEM',status:'DONE',content:'# Resuming from a compaction\nnewer'})+'\n');
   await b.flush();
   expect(b.latestStepUsage).toBeUndefined();

   await appendFile(file,JSON.stringify({step_index:2837,type:'PLANNER_RESPONSE',status:'DONE',content:'fresh',input_tokens:500,cache_read_tokens:1200,output_tokens:45})+'\n');
   await b.flush();
   expect(b.latestStepUsage).toEqual({stepIndex:2837,input_tokens:500,cache_read_tokens:1200,output_tokens:45});
 });

 it('delivers SYSTEM_ERROR and GENERIC terminal error/cancel statuses while keeping baseline/step deduplication and filtering non-DONE PLANNER_RESPONSE',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-terminal-bridge-'));roots.push(home);
   const file=agyTranscriptFile(home,'terminal-statuses')!;await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,[
     JSON.stringify({step_index:0,type:'SYSTEM_ERROR',status:'ERROR',content:'old error'}),
     JSON.stringify({step_index:1,type:'GENERIC',status:'CANCELLED',content:'old cancel'}),
   ].join('\n')+'\n');

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(cb).not.toHaveBeenCalled();

   await appendFile(file,[
     JSON.stringify({step_index:2,type:'PLANNER_RESPONSE',status:'DONE',content:'Ask?',tool_calls:[{name:'ask_question'}]}),
     JSON.stringify({step_index:3,type:'PLANNER_RESPONSE',status:'ERROR',content:'filtered planner err'}),
     JSON.stringify({step_index:4,type:'PLANNER_RESPONSE',status:'CANCELLED',content:'filtered planner cancel'}),
     JSON.stringify({step_index:5,type:'SYSTEM_ERROR',status:'ERROR',content:'upstream failed'}),
     JSON.stringify({step_index:6,type:'GENERIC',status:'CANCELLED',content:'cancelled'}),
     JSON.stringify({step_index:7,type:'GENERIC',status:'ERROR',content:'tool failed'}),
     JSON.stringify({step_index:8,type:'GENERIC',status:'DONE',content:'tool done'}),
     JSON.stringify({step_index:7,type:'GENERIC',status:'ERROR',content:'duplicate'}),
   ].join('\n')+'\n');
   await b.flush();

   expect(cb.mock.calls.map(([r])=>[r.step_index,r.type,r.status])).toEqual([
     [2,'PLANNER_RESPONSE','DONE'],
     [5,'SYSTEM_ERROR','ERROR'],
     [6,'GENERIC','CANCELLED'],
     [7,'GENERIC','ERROR'],
     [8,'GENERIC','DONE'],
   ]);
 });

 it('ignores spurious same-inode rename events (macOS kqueue NOTE_ATTRIB) while still flushing appends/truncation and rebinding on real rotation or unlink',async()=>{
   watchGate.emulateHealthyWatcherOnHostEnospc=true;
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-spurious-rename-'));roots.push(home);
   const file=agyTranscriptFile(home,'same-inode-rename')!;
   await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0,'initial'));

   const baseFileWatches=watchGate.fileWatchCount;
   const baseFileCloses=watchGate.fileWatcherCloses;
   const baseWatchFile=watchGate.watchFileCount;
   watchGate.dropDirectoryEvents=true;

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
   expect(watchGate.watchFileCount-baseWatchFile).toBe(0);
   expect(typeof watchGate.lastFileWatchCb).toBe('function');

   // 1. Spurious 'rename' on the exact same (dev, ino) must NOT close or rebind fileWatcher,
   //    and must still schedule delivery of a concurrent append.
   await appendFile(file,row(1,'after-spurious-rename'));
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   expect(cb.mock.calls[0][0]).toMatchObject({step_index:1,content:'after-spurious-rename'});
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);
   expect(watchGate.watchFileCount-baseWatchFile).toBe(0);

   // 2. In-place truncation on the same inode + spurious 'rename' keeps the watcher attached and flushes.
   await writeFile(file,row(2,'after-truncate'));
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   expect(cb.mock.calls[1][0]).toMatchObject({step_index:2,content:'after-truncate'});
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);

   // 3. Real rotation (new inode) closes stale watcher and rebinds exactly once.
   const staleFileCb=watchGate.lastFileWatchCb!;
   await rename(file,file+'.rotated');
   await writeFile(file,row(3,'after-real-rotation'));
   staleFileCb('rename',path.basename(file));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(3),waitOpts);
   expect(cb.mock.calls[2][0]).toMatchObject({step_index:3,content:'after-real-rotation'});
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(1);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(2);
   const currentFileCb=watchGate.lastFileWatchCb!;
   expect(currentFileCb).not.toBe(staleFileCb);

   // 3b. Stale watcher callback fired after rebind (bridge still open, no pending timer)
   //     must be a complete no-op while the current watcher callback still schedules.
   watchGate.dropFileEvents=true;
   await vi.waitFor(()=>expect((b as any).timer).toBeUndefined(),waitOpts);
   await appendFile(file,row(4,'only-current-watcher'));
   staleFileCb('rename',path.basename(file));
   staleFileCb('change',path.basename(file));
   expect((b as any).timer).toBeUndefined();
   await new Promise(r=>setTimeout(r,180));
   expect(cb).toHaveBeenCalledTimes(3);
   currentFileCb('change',path.basename(file));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(4),waitOpts);
   expect(cb.mock.calls[3][0]).toMatchObject({step_index:4,content:'only-current-watcher'});
   watchGate.dropFileEvents=false;

   // 4. Delete without immediate recreate closes watcher and discovers late replacement via pendingFileProbe.
   await unlink(file);
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(2);
   await new Promise(r=>setTimeout(r,200));
   await writeFile(file,row(5,'late-replacement'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(5),waitOpts);
   expect(cb.mock.calls[4][0]).toMatchObject({step_index:5,content:'late-replacement'});
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(3);

   // 5. Replacing the path with a non-regular entry (directory) closes the stale watcher.
   await unlink(file);
   await mkdir(file);
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(3);
   await rm(file,{recursive:true,force:true});

   // 6. Post-close event is a safe no-op.
   b.close();
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(3);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(3);
 });

 it('falls back to fs.watchFile on ENOSPC/EMFILE and watcher errors, recovers when fs.watch succeeds, and unwatchFiles cleanly on recovery and close',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-watch-fallback-'));roots.push(home);
   const file=agyTranscriptFile(home,'enospc-fallback')!;

   // 1. Forced ENOSPC before dir/file exist must arm watchFile fallback (works identically on healthy & ENOSPC hosts).
   watchGate.forceWatchError='ENOSPC';
   const baseWatchFile=watchGate.watchFileCount;
   const baseUnwatchFile=watchGate.unwatchFileCount;
   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(watchGate.watchFileCount-baseWatchFile).toBe(1);
   expect(watchGate.activeWatchFilePaths.has(file)).toBe(true);

   // Directory/file creation, appends, and rotation must all deliver via watchFile fallback.
   await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0,'created-under-enospc'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   await appendFile(file,row(1,'appended-under-enospc'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
   await rename(file,file+'.old');
   await writeFile(file,row(0,'created-under-enospc')+row(2,'rotated-under-enospc'));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(3),waitOpts);
   expect(cb.mock.calls.map(([r])=>r.content)).toEqual([
     'created-under-enospc',
     'appended-under-enospc',
     'rotated-under-enospc',
   ]);

   // 2. When fs.watch recovers on subsequent flush, unwatchFile must detach the fallback listener (no polling while healthy).
   watchGate.forceWatchError=undefined;
   watchGate.emulateHealthyWatcherOnHostEnospc=true;
   await b.flush();
   expect(watchGate.unwatchFileCount).toBeGreaterThan(baseUnwatchFile);
   expect(watchGate.activeWatchFilePaths.has(file)).toBe(false);

   // 3. While fs.watch is healthy, starting a new bridge must NOT activate watchFile.
   const file2=agyTranscriptFile(home,'healthy-then-error')!;
   await mkdir(path.dirname(file2),{recursive:true});
   await writeFile(file2,row(0,'baseline'));
   const healthyBaseWatchFile=watchGate.watchFileCount;
   const cb2=vi.fn(),b2=new AgyTranscriptBridge(file2,cb2);bridges.push(b2);
   await b2.start(false);
   expect(watchGate.watchFileCount).toBe(healthyBaseWatchFile);

   // Emit watcher error on both dir & file watchers under subsequent EMFILE: must fall back to watchFile cleanly.
   watchGate.forceWatchError='EMFILE';
   watchGate.lastDirWatcher?.emit('error',new Error('dir watcher error'));
   watchGate.lastFileWatcher?.emit('error',new Error('file watcher error'));
   await vi.waitFor(()=>expect(watchGate.watchFileCount).toBeGreaterThan(healthyBaseWatchFile),waitOpts);
   await appendFile(file2,row(1,'after-watcher-error'));
   await vi.waitFor(()=>expect(cb2).toHaveBeenCalledTimes(1),waitOpts);
   expect(cb2.mock.calls[0][0].content).toBe('after-watcher-error');

   // 4. close() must always detach watchFile cleanly; resume() under ENOSPC re-arms and close() detaches again.
   b2.close();
   expect(watchGate.activeWatchFilePaths.has(file2)).toBe(false);
   await appendFile(file2,row(2,'while-closed'));
   await new Promise(r=>setTimeout(r,220));
   expect(cb2).toHaveBeenCalledTimes(1);

   await b2.resume();
   expect(cb2).toHaveBeenCalledTimes(2);
   expect(watchGate.activeWatchFilePaths.has(file2)).toBe(true);
   b2.close();
   expect(watchGate.activeWatchFilePaths.has(file2)).toBe(false);
 });

 it('rewinds trailing RUNNING rows for same-inode in-place terminal overwrites (larger and smaller) across PLANNER_RESPONSE and GENERIC without spinning',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-inplace-'));roots.push(home);
   const file=agyTranscriptFile(home,'inplace-rewrite')!;await mkdir(path.dirname(file),{recursive:true});

   const initLine=JSON.stringify({step_index:10,type:'USER_INPUT',status:'DONE',source:'USER_EXPLICIT',content:'hello'})+'\n';
   const runningPlanner=JSON.stringify({step_index:11,type:'PLANNER_RESPONSE',status:'RUNNING',content:'partial'})+'\n';
   await writeFile(file,initLine+runningPlanner);
   const origIno=statSync(file).ino;

   const events:Array<{row:any;incarnation?:string}>=[];
   const b=new AgyTranscriptBridge(file,(r,cursor)=>events.push({row:r,incarnation:cursor?.incarnation}));
   bridges.push(b);
   await b.start(true);
   expect(events.map(e=>[e.row.step_index,e.row.status])).toEqual([[10,'DONE']]);

   // Repeated flushes while trailing row remains RUNNING must not emit or spin.
   const readsBeforeNoop=streamGate.reads;
   await b.flush();
   expect(events).toHaveLength(1);
   expect(streamGate.reads-readsBeforeNoop).toBe(1);

   // In-place overwrite on same inode with LARGER content (size > previous offset).
   const doneLargerPlanner=JSON.stringify({step_index:11,type:'PLANNER_RESPONSE',status:'DONE',content:'partial -> complete much longer final answer'})+'\n';
   await writeFile(file,initLine+doneLargerPlanner);
   expect(statSync(file).ino).toBe(origIno);
   await b.flush();
   expect(events.map(e=>[e.row.step_index,e.row.status,e.row.content])).toEqual([
     [10,'DONE','hello'],
     [11,'DONE','partial -> complete much longer final answer'],
   ]);
   expect(events[1].incarnation?.endsWith(':0')).toBe(true);

   // Trailing GENERIC ask_question RUNNING -> same-inode SMALLER CANCELED overwrite (no truncationEpoch bump).
   const baseContent=initLine+doneLargerPlanner;
   const runningAsk=JSON.stringify({step_index:12,type:'GENERIC',status:'RUNNING',content:'awaiting user choice'})+'\n';
   await writeFile(file,baseContent+runningAsk);
   await b.flush();
   expect(events).toHaveLength(2);

   const canceledAsk=JSON.stringify({step_index:12,type:'GENERIC',status:'CANCELED',content:'cancelled'})+'\n';
   await truncate(file,Buffer.byteLength(baseContent+canceledAsk,'utf8'));
   await writeFile(file,baseContent+canceledAsk);
   expect(statSync(file).ino).toBe(origIno);
   await b.flush();
   expect(events[2]).toMatchObject({
     row:{step_index:12,type:'GENERIC',status:'CANCELED',content:'cancelled'},
   });
   expect(events[2].incarnation?.endsWith(':0')).toBe(true);

   // Trailing GENERIC background-task RUNNING emitted once, not duplicated on noop flush, then updated in-place to DONE.
   const afterCancel=baseContent+canceledAsk;
   const runningBg=JSON.stringify({step_index:13,type:'GENERIC',status:'RUNNING',content:'Tool is running as a background task with task id: bg-1'})+'\n';
   await writeFile(file,afterCancel+runningBg);
   await b.flush();
   expect(events[3]).toMatchObject({row:{step_index:13,type:'GENERIC',status:'RUNNING'}});
   await b.flush();
   expect(events).toHaveLength(4);

   const doneBg=JSON.stringify({step_index:13,type:'GENERIC',status:'DONE',content:'Tool finished cleanly with full summary'})+'\n';
   await writeFile(file,afterCancel+doneBg);
   await b.flush();
   expect(events[4]).toMatchObject({row:{step_index:13,type:'GENERIC',status:'DONE',content:'Tool finished cleanly with full summary'}});

   // Superseded in-flight GENERIC rows (background task and ordinary pending GENERIC/ask_question)
   // followed by a committed USER_INPUT DONE must still deliver their terminal transitions once across
   // equal-size, larger-size, smaller-size same-inode overwrites and inode rotation without spinning.
   const afterBg=afterCancel+doneBg;
   const supersededBgRunning=JSON.stringify({step_index:14,type:'GENERIC',status:'RUNNING',content:'Tool is running as a background task with task id: bg-14'})+'\n';
   const supersededAskRunning=JSON.stringify({step_index:15,type:'GENERIC',status:'RUNNING',content:'awaiting choice...'})+'\n';
   const committedInput=JSON.stringify({step_index:16,type:'USER_INPUT',status:'DONE',source:'USER_EXPLICIT',content:'next prompt'})+'\n';
   await writeFile(file,afterBg+supersededBgRunning+supersededAskRunning+committedInput);
   await b.flush();
   expect(events.map(e=>[e.row.step_index,e.row.type,e.row.status])).toEqual([
     [10,'USER_INPUT','DONE'],
     [11,'PLANNER_RESPONSE','DONE'],
     [12,'GENERIC','CANCELED'],
     [13,'GENERIC','RUNNING'],
     [13,'GENERIC','DONE'],
     [14,'GENERIC','RUNNING'],
     [16,'USER_INPUT','DONE'],
   ]);

   // Unchanged-file flushes do not duplicate step 14 RUNNING, replay step 16, or schedule spin loops.
   const eventsBeforeNoop=events.length;
   await b.flush();
   await new Promise(r=>setTimeout(r,80));
   expect(events).toHaveLength(eventsBeforeNoop);

   // Equal-size same-inode overwrite of step 14 background task RUNNING -> DONE (pad content to exact byte match).
   const eqBase=JSON.stringify({step_index:14,type:'GENERIC',status:'DONE',content:'bg14 '})+'\n';
   const targetLen=Buffer.byteLength(supersededBgRunning,'utf8');
   const eqContent='bg14 '+'x'.repeat(Math.max(0,targetLen-Buffer.byteLength(eqBase,'utf8')));
   const eqBgDone=JSON.stringify({step_index:14,type:'GENERIC',status:'DONE',content:eqContent})+'\n';
   expect(Buffer.byteLength(eqBgDone,'utf8')).toBe(targetLen);
   await writeFile(file,afterBg+eqBgDone+supersededAskRunning+committedInput);
   expect(statSync(file).ino).toBe(origIno);
   await b.flush();
   expect(events[eventsBeforeNoop]).toMatchObject({
     row:{step_index:14,type:'GENERIC',status:'DONE',content:eqContent},
   });

   // Larger-size same-inode overwrite of step 15 ordinary GENERIC RUNNING -> DONE.
   const largerAskDone=JSON.stringify({step_index:15,type:'GENERIC',status:'DONE',content:'User answered option A with extensive follow-up details'})+'\n';
   await writeFile(file,afterBg+eqBgDone+largerAskDone+committedInput);
   expect(statSync(file).ino).toBe(origIno);
   await b.flush();
   expect(events[eventsBeforeNoop+1]).toMatchObject({
     row:{step_index:15,type:'GENERIC',status:'DONE',content:'User answered option A with extensive follow-up details'},
   });

   // Open GENERIC RUNNING step before USER_INPUT also survives smaller same-inode truncation AND inode rotation,
   // while PLANNER_RESPONSE RUNNING -> ERROR/CANCELED remains excluded by allowTerminalErrorOrCancel.
   const committedBlock=afterBg+eqBgDone+largerAskDone+committedInput;
   const openBg17=JSON.stringify({step_index:17,type:'GENERIC',status:'RUNNING',content:'Tool is running as a background task with task id: bg-17 pad-1234567890'})+'\n';
   const plannerRunning18=JSON.stringify({step_index:18,type:'PLANNER_RESPONSE',status:'RUNNING',content:'thinking'})+'\n';
   const committed19=JSON.stringify({step_index:19,type:'USER_INPUT',status:'DONE',source:'USER_EXPLICIT',content:'after 17'})+'\n';
   await writeFile(file,committedBlock+openBg17+plannerRunning18+committed19);
   await b.flush();
   expect(events.slice(eventsBeforeNoop+2).map(e=>[e.row.step_index,e.row.type,e.row.status])).toEqual([
     [17,'GENERIC','RUNNING'],
     [19,'USER_INPUT','DONE'],
   ]);

   // Smaller same-inode truncation updating step 17 -> DONE while step 18 PLANNER_RESPONSE -> ERROR is excluded.
   const smallerDone17=JSON.stringify({step_index:17,type:'GENERIC',status:'DONE',content:'ok'})+'\n';
   const plannerErr18=JSON.stringify({step_index:18,type:'PLANNER_RESPONSE',status:'ERROR',content:'filtered'})+'\n';
   const smallerPayload=committedBlock+smallerDone17+plannerErr18+committed19;
   await truncate(file,Buffer.byteLength(smallerPayload,'utf8'));
   await writeFile(file,smallerPayload);
   expect(statSync(file).ino).toBe(origIno);
   await b.flush();
   expect(events.slice(eventsBeforeNoop+4).map(e=>[e.row.step_index,e.row.type,e.row.status])).toEqual([
     [17,'GENERIC','DONE'],
   ]);

   // Inode rotation: open step 20 GENERIC RUNNING + committed step 21 -> rotated new inode updates step 20 -> CANCELED.
   const openAsk20=JSON.stringify({step_index:20,type:'GENERIC',status:'RUNNING',content:'ask 20'})+'\n';
   const committed21=JSON.stringify({step_index:21,type:'USER_INPUT',status:'DONE',source:'USER_EXPLICIT',content:'after 20'})+'\n';
   await writeFile(file,smallerPayload+openAsk20+committed21);
   await b.flush();
   expect(events[events.length-1]).toMatchObject({row:{step_index:21,type:'USER_INPUT',status:'DONE'}});

   await rename(file,file+'.rot');
   const rotatedCancel20=JSON.stringify({step_index:20,type:'GENERIC',status:'CANCELED',content:'user canceled 20'})+'\n';
   await writeFile(file,smallerPayload+rotatedCancel20+committed21);
   expect(statSync(file).ino).not.toBe(origIno);
   await b.flush();
   expect(events[events.length-1]).toMatchObject({row:{step_index:20,type:'GENERIC',status:'CANCELED',content:'user canceled 20'}});

   // Once no GENERIC RUNNING steps remain open, repeated flushes perform zero stream reads.
   const readsAfterAllClosed=streamGate.reads;
   await b.flush();
   expect(streamGate.reads).toBe(readsAfterAllClosed);
 });

});
