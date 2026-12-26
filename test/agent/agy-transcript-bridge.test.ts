import {afterAll,afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,appendFile,rename,rm,unlink} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
const streamGate=vi.hoisted(()=>({pauseNext:false,entered:false,release:undefined as undefined|(()=>void),reads:0}));
const statGate=vi.hoisted(()=>({
  pauseNext:false,
  pauseAfterActual:false,
  entered:false,
  release:undefined as undefined|(()=>void),
  calls:0,
}));
vi.mock('node:fs/promises',async original=>{
  const actual=await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat:(async(...args:Parameters<typeof actual.stat>)=>{
      statGate.calls++;
      if(statGate.pauseAfterActual){
        statGate.pauseAfterActual=false;
        const result=await actual.stat(...args);
        statGate.entered=true;
        await new Promise<void>(resolve=>{statGate.release=resolve;});
        return result;
      }
      if(statGate.pauseNext){
        statGate.pauseNext=false;
        statGate.entered=true;
        await new Promise<void>(resolve=>{statGate.release=resolve;});
      }
      return actual.stat(...args);
    }) as typeof actual.stat,
  };
});
const watchGate=vi.hoisted(()=>({
  hostPlatform:process.platform,
  dropDirectoryEvents:false,
  dropFileEvents:false,
  fileWatchCount:0,
  fileWatcherCloses:0,
  dirWatchCount:0,
  realDirWatchCount:0,
  dirWatcherCloses:0,
  dirWatchOpts:[] as Array<{filename:string;opts:unknown}>,
  lastFileWatchOpts:undefined as unknown,
  lastFileWatchCb:undefined as undefined|((eventType:'rename'|'change',changedFile:string|Buffer|null)=>void),
}));
vi.mock('node:fs',async original=>{
  const actual=await original<typeof import('node:fs')>();
  return {
    ...actual,
    watch:((filename:Parameters<typeof actual.watch>[0],options?:any,listener?:any)=>{
      const cb=typeof options==='function'?options:listener;
      const opts=typeof options==='function'?undefined:options;
      const isTranscriptFile=String(filename).endsWith('transcript_full.jsonl');
      if(isTranscriptFile){
        watchGate.fileWatchCount++;
        watchGate.lastFileWatchOpts=opts;
      }else{
        watchGate.dirWatchCount++;
        watchGate.dirWatchOpts.push({filename:String(filename),opts});
      }
      if(!isTranscriptFile&&process.platform!==watchGate.hostPlatform){
        // Never allocate real host directory watchers (e.g., macOS FSEvents) when simulating another platform.
        let closed=false;
        const fakeWatcher={
          on:()=>fakeWatcher,
          close:()=>{
            if(!closed){
              closed=true;
              watchGate.dirWatcherCloses++;
            }
          },
        };
        return fakeWatcher as unknown as ReturnType<typeof actual.watch>;
      }
      if(!isTranscriptFile){
        watchGate.realDirWatchCount++;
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
      const watcher=opts!==undefined
        ?actual.watch(filename,opts,wrapped as any)
        :actual.watch(filename,wrapped as any);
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
import {AgyTranscriptBridge,agyTranscriptFile,extractAgyInteractiveAnswerPayload,isAgyAskQuestionGenericAnswerRow} from '../../src/agent/agy-transcript-bridge.js';
const roots:string[]=[],bridges:AgyTranscriptBridge[]=[];
afterEach(async()=>{watchGate.dropDirectoryEvents=false;watchGate.dropFileEvents=false;watchGate.dirWatchOpts.length=0;statGate.pauseNext=false;statGate.pauseAfterActual=false;statGate.entered=false;statGate.release?.();statGate.release=undefined;statGate.calls=0;streamGate.pauseNext=false;streamGate.entered=false;streamGate.release?.();streamGate.release=undefined;for(const b of bridges.splice(0))b.close();for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
afterAll(()=>{if(watchGate.hostPlatform==='darwin')expect(watchGate.realDirWatchCount).toBe(0);});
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
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-spurious-rename-'));roots.push(home);
   const file=agyTranscriptFile(home,'same-inode-rename')!;
   await mkdir(path.dirname(file),{recursive:true});
   await writeFile(file,row(0,'initial'));

   const baseFileWatches=watchGate.fileWatchCount;
   const baseFileCloses=watchGate.fileWatcherCloses;
   watchGate.dropDirectoryEvents=true;

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
   expect(typeof watchGate.lastFileWatchCb).toBe('function');

   // 1. Spurious 'rename' on the exact same (dev, ino) must NOT close or rebind fileWatcher,
   //    and must still schedule delivery of a concurrent append.
   await appendFile(file,row(1,'after-spurious-rename'));
   watchGate.lastFileWatchCb!('rename',path.basename(file));
   await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
   expect(cb.mock.calls[0][0]).toMatchObject({step_index:1,content:'after-spurious-rename'});
   expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
   expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);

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

 it('delivers newly completed out-of-order ask_question GENERIC(DONE) rows exactly once across appends and rotations while keeping other out-of-order rows dropped',async()=>{
   const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-ask-ooo-'));roots.push(home);
   const file=agyTranscriptFile(home,'ask-out-of-order')!;await mkdir(path.dirname(file),{recursive:true});
   const askGeneric=(step_index:number,body:string,status='DONE')=>JSON.stringify({
     step_index,
     type:'GENERIC',
     source:'MODEL',
     status,
     content:`Created At: 2026-12-25T20:51:45+08:00\nCompleted At: 2026-12-25T20:53:09+08:00\nDuration: 1m24s\n${body}`,
   })+'\n';
   const historicalAsk=askGeneric(100,'A1: Answer to your earlier question(s):\nOld?\n\nYes');
   await writeFile(file,historicalAsk+row(7870,'Ask?'));

   const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
   await b.start(false);
   expect(cb).not.toHaveBeenCalled();

   // Intervening USER_INPUT advances lastStep to 7872.
   await appendFile(file,JSON.stringify({step_index:7872,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'<USER_REQUEST>\nnotification\n</USER_REQUEST>'})+'\n');
   await b.flush();
   expect(cb.mock.calls.map(([r])=>r.step_index)).toEqual([7872]);

   // Stale out-of-order non-ask rows and non-DONE ask rows must remain dropped.
   await appendFile(file,[
     row(7869,'stale planner'),
     JSON.stringify({step_index:7871,type:'GENERIC',source:'MODEL',status:'RUNNING',content:'Created At: 2026-12-25T20:51:45+08:00\nCompleted At: 2026-12-25T20:53:09+08:00\nDuration: 1m24s\nA1: pending'}),
     JSON.stringify({step_index:7871,type:'GENERIC',source:'MODEL',status:'DONE',content:'Command exited with code 0\nA1: fake'}),
     askGeneric(7871,'A1: Answer to your earlier question(s):\nChoose?\n\nOption A','ERROR'),
   ].join('\n')+'\n');
   await b.flush();
   expect(cb.mock.calls.map(([r])=>r.step_index)).toEqual([7872]);

   // Newly completed ask_question GENERIC(DONE) with step_index < lastStep (7871 < 7872)
   // MUST be delivered once with its live byteOffset without regressing lastStep.
   const liveAsk=askGeneric(7871,'A1: Answer to your earlier question(s):\nChoose?\n\nOption A');
   await appendFile(file,liveAsk);
   await b.flush();
   expect(cb).toHaveBeenCalledTimes(2);
   expect(cb.mock.calls[1][0]).toMatchObject({step_index:7871,type:'GENERIC',status:'DONE'});
   expect(cb.mock.calls[1][1].byteOffset).toBeGreaterThan(cb.mock.calls[0][1].byteOffset);

   // Duplicate liveAsk and historicalAsk on atomic rotation must NOT replay.
   await appendFile(file,liveAsk);
   await b.flush();
   expect(cb).toHaveBeenCalledTimes(2);

   await rename(file,file+'.old');
   await writeFile(file,historicalAsk+row(7870,'Ask?')+liveAsk+JSON.stringify({step_index:7872,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'<USER_REQUEST>\nnotification\n</USER_REQUEST>'})+'\n'+row(7873,'final'));
   await b.flush();
   expect(cb.mock.calls.map(([r])=>r.step_index)).toEqual([7872,7871,7873]);

   // Also verify atomic rename delivering a brand-new out-of-order 7874 before higher 7875.
   await appendFile(file,row(7875,'higher'));
   await b.flush();
   const newAsk=askGeneric(7874,'A1: Answer to your earlier question(s):\nSecond?\n\nOption B');
   await rename(file,file+'.old2');
   await writeFile(file,historicalAsk+row(7870,'Ask?')+liveAsk+newAsk+row(7875,'higher'));
   await b.flush();
   expect(cb.mock.calls.map(([r])=>r.step_index)).toEqual([7872,7871,7873,7875,7874]);

   // Direct parser contract checks (including Incident #1 middle-truncated & non-MODEL rejection).
   expect(extractAgyInteractiveAnswerPayload({step_index:1,type:'GENERIC',source:'MODEL',status:'DONE',content:'Created At: t1\nCompleted At: t2\nDuration: 3s\nA1: first\nline 2\nA2: second'})?.sections).toEqual(['first\nline 2','second']);
   expect(extractAgyInteractiveAnswerPayload({step_index:1,type:'GENERIC',source:'MODEL',status:'DONE',content:"Created At: t1\nCompleted At: t2\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/out.txt\n\nHere is a preview with the middle of the output truncated:\nDuration: 23m16s\nA1: head content\n<truncated 1200 of 1800 bytes from the middle of the output>\ntail answer"})).toMatchObject({
     middleTruncated:true,
     prefix:'head content',
     suffix:'tail answer',
   });
   expect(extractAgyInteractiveAnswerPayload({step_index:1,type:'GENERIC',source:'MODEL',status:'DONE',content:'Command exited with code 0\nA1: spoof'})).toBeUndefined();
   expect(extractAgyInteractiveAnswerPayload({step_index:1,type:'GENERIC',source:'SYSTEM',status:'DONE',content:'Created At: t1\nCompleted At: t2\nDuration: 3s\nA1: ok'})).toBeUndefined();
   expect(isAgyAskQuestionGenericAnswerRow({step_index:1,type:'GENERIC',source:'MODEL',status:'DONE',content:'Created At: t1\nCompleted At: t2\nDuration: 3s\nA1: ok'})).toBe(true);
   expect(isAgyAskQuestionGenericAnswerRow({step_index:1,type:'GENERIC',source:'MODEL',status:'ERROR',content:'Created At: t1\nCompleted At: t2\nDuration: 3s\nA1: ok'})).toBe(false);
 });

 it('skips all fs.watch(dir) calls on Darwin (relying on file kqueue + rotation stat probe with zero close/rebind races), uses non-recursive on Linux, and recurses only for win32 ancestors',async()=>{
   const origPlatformDesc=Object.getOwnPropertyDescriptor(process,'platform')!;
   const withPlatform=async<T>(platform:NodeJS.Platform,fn:()=>Promise<T>):Promise<T>=>{
     Object.defineProperty(process,'platform',{...origPlatformDesc,value:platform});
     try{return await fn();}
     finally{Object.defineProperty(process,'platform',origPlatformDesc);}
   };

   // 1. Darwin with existing target directory (dir === target):
   //    - ZERO fs.watch(dir) calls (and ZERO real host dir watches)
   //    - Binds fs.watch(file, { persistent: false })
   //    - Same-inode append with file events silenced proves probe does NOT call schedule/read/deliver on unchanged (dev, ino),
   //      and explicit file callback delivers it exactly once
   //    - File rotation (new inode) with file events silenced IS detected by the probe and rebinds cleanly
   //    - Stale in-flight stat holding the OLD inode result resolving after close()+inode-replace+resume()
   //      (and after close()) never schedules or closes the new watcher
   await withPlatform('darwin',async()=>{
     const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-darwin-exact-'));roots.push(home);
     const file=agyTranscriptFile(home,'exact-darwin')!;
     const targetDir=path.dirname(file);
     await mkdir(targetDir,{recursive:true});
     await writeFile(file,row(0,'init'));
     const baseDirOpts=watchGate.dirWatchOpts.length;
     const baseRealDirWatches=watchGate.realDirWatchCount;
     const baseFileWatches=watchGate.fileWatchCount;
     const baseFileCloses=watchGate.fileWatcherCloses;

     const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
     await b.start(false);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([]);
     expect(watchGate.realDirWatchCount).toBe(baseRealDirWatches);
     expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);
     expect(watchGate.lastFileWatchOpts).toEqual({persistent:false});

     // Same-inode append while file events are silent: probe must run >=2 times without calling schedule(), read(), or delivering.
     const scheduleSpy=vi.spyOn(b as any,'schedule');
     const readSpy=vi.spyOn(b as any,'read');
     try{
       watchGate.dropFileEvents=true;
       await appendFile(file,row(1,'same-inode-silent'));
       const statsBeforeProbe=statGate.calls;
       await vi.waitFor(()=>expect(statGate.calls).toBeGreaterThanOrEqual(statsBeforeProbe+2),waitOpts);
       expect(scheduleSpy).not.toHaveBeenCalled();
       expect(readSpy).not.toHaveBeenCalled();
       expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(0);
       expect(cb).not.toHaveBeenCalled();

       // Firing the current kqueue file callback delivers the same-inode append exactly once.
       watchGate.lastFileWatchCb!('change',path.basename(file));
       await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
       expect(cb.mock.calls[0][0]).toMatchObject({step_index:1,content:'same-inode-silent'});
       expect(readSpy).toHaveBeenCalledTimes(1);

       // File rotation (new inode) with file events silent is detected by Darwin's stat probe and rebinds.
       await rename(file,file+'.rotated');
       await writeFile(file,row(0,'init')+row(1,'same-inode-silent')+row(2,'darwin-file-rotated'));
       await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
       expect(cb.mock.calls[1][0]).toMatchObject({step_index:2,content:'darwin-file-rotated'});
       expect(watchGate.fileWatcherCloses-baseFileCloses).toBeGreaterThanOrEqual(1);
       expect(watchGate.fileWatchCount-baseFileWatches).toBe(2);

       // Subsequent append arrives purely via the rebound file kqueue watcher.
       watchGate.dropFileEvents=false;
       await appendFile(file,row(3,'darwin-post-rot-append'));
       await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(3),waitOpts);
       expect(cb.mock.calls[2][0]).toMatchObject({step_index:3,content:'darwin-post-rot-append'});

       // Race test: capture the OLD inode inside actual.stat(), pause before returning,
       // close(), replace the file with a NEW inode, resume() (binding a new watcher),
       // then release the stale OLD-inode stat -> must NOT schedule or close the new watcher.
       statGate.pauseAfterActual=true;statGate.entered=false;statGate.release=undefined;
       await vi.waitFor(()=>expect(statGate.entered).toBe(true),waitOpts);
       b.close();
       await rename(file,file+'.race-old');
       await writeFile(file,row(0,'init')+row(1,'same-inode-silent')+row(2,'darwin-file-rotated')+row(3,'darwin-post-rot-append')+row(4,'new-inode-after-resume'));
       await b.resume();
       expect(cb).toHaveBeenCalledTimes(4);
       expect(cb.mock.calls[3][0]).toMatchObject({step_index:4,content:'new-inode-after-resume'});
       const watchesAfterResume=watchGate.fileWatchCount;
       const closesAfterResume=watchGate.fileWatcherCloses;
       scheduleSpy.mockClear();
       statGate.release?.();
       await new Promise(r=>setTimeout(r,80));
       expect(watchGate.fileWatcherCloses).toBe(closesAfterResume);
       expect(watchGate.fileWatchCount).toBe(watchesAfterResume);
       expect(scheduleSpy).not.toHaveBeenCalled();
       expect(cb).toHaveBeenCalledTimes(4);
       expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([]);
       expect(watchGate.realDirWatchCount).toBe(baseRealDirWatches);

       // Post-close race: stale OLD-inode stat resolving after close() never schedules a timer.
       statGate.pauseAfterActual=true;statGate.entered=false;statGate.release=undefined;
       await vi.waitFor(()=>expect(statGate.entered).toBe(true),waitOpts);
       b.close();
       const closesAfterFinalClose=watchGate.fileWatcherCloses;
       scheduleSpy.mockClear();
       statGate.release?.();
       await new Promise(r=>setTimeout(r,80));
       expect(scheduleSpy).not.toHaveBeenCalled();
       expect((b as any).timer).toBeUndefined();
       expect(watchGate.fileWatcherCloses).toBe(closesAfterFinalClose);
       expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(watchGate.fileWatchCount-baseFileWatches);
     }finally{
       watchGate.dropFileEvents=false;
       scheduleSpy.mockRestore();
       readSpy.mockRestore();
     }
   });

   // 2. Darwin with missing multi-level ancestors (dir !== target):
   //    - ZERO fs.watch(dir) calls at every stage
   //    - Discovers nested creation, appends, and parent-directory rotation even when file events are silent
   await withPlatform('darwin',async()=>{
     const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-darwin-ancestor-'));roots.push(home);
     const file=agyTranscriptFile(home,'darwin-nested')!;
     const targetDir=path.dirname(file);
     const baseDirOpts=watchGate.dirWatchOpts.length;
     const baseFileWatches=watchGate.fileWatchCount;
     const baseFileCloses=watchGate.fileWatcherCloses;

     const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
     await b.start(false);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([]);

     await mkdir(targetDir,{recursive:true});
     await writeFile(file,row(0,'nested-created'));
     await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
     expect(cb.mock.calls[0][0]).toMatchObject({step_index:0,content:'nested-created'});
     expect(watchGate.fileWatchCount-baseFileWatches).toBe(1);

     // Parent-directory rotation with file events dropped proves the Darwin stat probe detects (dev, ino) change.
     watchGate.dropFileEvents=true;
     await rename(targetDir,targetDir+'.old');
     await mkdir(targetDir);
     await writeFile(file,row(1,'after-dir-rotation'));
     await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(2),waitOpts);
     expect(cb.mock.calls[1][0]).toMatchObject({step_index:1,content:'after-dir-rotation'});
     expect(watchGate.fileWatcherCloses-baseFileCloses).toBeGreaterThanOrEqual(1);
     expect(watchGate.fileWatchCount-baseFileWatches).toBe(2);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([]);
     watchGate.dropFileEvents=false;

     b.close();
     expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(watchGate.fileWatchCount-baseFileWatches);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([]);
   });

   // 3. Linux keeps non-recursive { persistent: false } dir watch for both dir === target and dir !== target.
   await withPlatform('linux',async()=>{
     const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-linux-exact-'));roots.push(home);
     const file=agyTranscriptFile(home,'linux-exact')!;
     await mkdir(path.dirname(file),{recursive:true});
     await writeFile(file,row(0,'init'));
     const baseDirOpts=watchGate.dirWatchOpts.length;
     const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
     await b.start(false);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([
       {filename:path.dirname(file),opts:{persistent:false}},
     ]);
     b.close();
   });

   await withPlatform('linux',async()=>{
     const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-linux-ancestor-'));roots.push(home);
     const file=agyTranscriptFile(home,'linux-nested')!;
     const baseDirOpts=watchGate.dirWatchOpts.length;
     const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
     await b.start(false);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([
       {filename:home,opts:{persistent:false}},
     ]);
     b.close();
   });

   // 4. Windows keeps { persistent: false, recursive: true } only for dir !== target,
   //    and narrows to { persistent: false } once target directory exists.
   await withPlatform('win32',async()=>{
     const home=await mkdtemp(path.join(tmpdir(),'imcodes-ag-win32-ancestor-'));roots.push(home);
     const file=agyTranscriptFile(home,'win32-nested')!;
     const targetDir=path.dirname(file);
     const baseDirOpts=watchGate.dirWatchOpts.length;
     const baseRealDirWatches=watchGate.realDirWatchCount;
     const baseDirWatches=watchGate.dirWatchCount;
     const baseDirCloses=watchGate.dirWatcherCloses;
     const baseFileWatches=watchGate.fileWatchCount;
     const baseFileCloses=watchGate.fileWatcherCloses;

     const cb=vi.fn(),b=new AgyTranscriptBridge(file,cb);bridges.push(b);
     await b.start(false);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts)).toEqual([
       {filename:home,opts:{persistent:false,recursive:true}},
     ]);

     await mkdir(targetDir,{recursive:true});
     await writeFile(file,row(0,'win32-created'));
     await vi.waitFor(()=>expect(cb).toHaveBeenCalledTimes(1),waitOpts);
     expect(watchGate.dirWatchOpts.slice(baseDirOpts).at(-1)).toEqual({
       filename:targetDir,
       opts:{persistent:false},
     });

     b.close();
     expect(watchGate.dirWatcherCloses-baseDirCloses).toBe(watchGate.dirWatchCount-baseDirWatches);
     expect(watchGate.fileWatcherCloses-baseFileCloses).toBe(watchGate.fileWatchCount-baseFileWatches);
     if(watchGate.hostPlatform!=='win32'){
       expect(watchGate.realDirWatchCount).toBe(baseRealDirWatches);
     }
   });
 });

});
