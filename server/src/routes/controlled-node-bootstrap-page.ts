import { CONTROLLED_NODE_ABI_EDGE, CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD } from '../../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH,
  CONTROLLED_NODE_INSTALL_EXECUTABLE_TOKEN_PARAM,
  CONTROLLED_NODE_INSTALL_EXECUTABLE_TOKEN_TTL_MS,
  CONTROLLED_NODE_INSTALL_PAYLOAD_PATH,
} from '../../../shared/controlled-node-install.js';
import {
  createEnrollmentTrailerEncoder, ENROLLMENT_BLOB_MAGIC, ENROLLMENT_BLOB_MAX_BODY_BYTES, ENROLLMENT_BLOB_VERSION,
} from '../../../shared/remote-exec.js';
import {
  createWindowsAuthenticodeEnrollmentCodec, IMCODES_ENROLLMENT_CERTIFICATE_TYPE, WINDOWS_PE_ENROLLMENT_HEADER_BYTES,
} from '../../../shared/windows-authenticode-enrollment.js';

/** Build the system-browser bridge for copied controlled-node links. */
export function buildControlledNodeBootstrapPage(nonce: string): string {
  const script = `
(function(){
  'use strict';
  var MAX_BLOB_BYTES=2147483648;
  var payloadPath=${JSON.stringify(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH)};
  var originArtifactPath=${JSON.stringify(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH)};
  var originTokenParam=${JSON.stringify(CONTROLLED_NODE_INSTALL_EXECUTABLE_TOKEN_PARAM)};
  // Leave time on the origin token after both external attempts time out.
  var externalTimeout=${Math.floor(CONTROLLED_NODE_INSTALL_EXECUTABLE_TOKEN_TTL_MS * 0.4)};
  var encodeTrailer=(${createEnrollmentTrailerEncoder.toString()})(
    ${JSON.stringify(ENROLLMENT_BLOB_MAGIC)},${ENROLLMENT_BLOB_VERSION},${ENROLLMENT_BLOB_MAX_BODY_BYTES});
  var peCodec=(${createWindowsAuthenticodeEnrollmentCodec.toString()})(${IMCODES_ENROLLMENT_CERTIFICATE_TYPE});
  var status=document.getElementById('download-status');
  var detail=document.getElementById('download-detail');
  var progress=document.getElementById('download-progress');
  var cancelButton=document.getElementById('download-cancel');
  var abiField=${JSON.stringify(CONTROLLED_NODE_ABI_PROFILE_FIELD)};
  var modernAbi=${JSON.stringify(CONTROLLED_NODE_ABI_MODERN)};
  var compatAbi=${JSON.stringify(CONTROLLED_NODE_ABI_GLIBC217)};
  var edgeAbi=${JSON.stringify(CONTROLLED_NODE_ABI_EDGE)};
  var fragments=new URLSearchParams(location.hash.slice(1));
  var profiles=fragments.getAll(abiField);
  var abiProfile=profiles.length===0?modernAbi:profiles.length===1?profiles[0]:null;
  var abiValid=abiProfile===modernAbi||abiProfile===compatAbi||abiProfile===edgeAbi;
  var ticketMatch=location.hash.slice(1).match(/(?:^|&)ticket=([A-Za-z0-9_-]{8,128})(?:&|$)/);
  var ticket=ticketMatch&&ticketMatch[1]||'';
  var fragmentScrubbed=true;
  try{history.replaceState(null,'',location.pathname+location.search)}catch(_error){fragmentScrubbed=false}

  var xhr=null;
  var objectUrl='';
  var settled=false;
  var startedAt=performance.now();
  var numberFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
  var integerFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:0});

  function formatBytes(value){
    var amount=Number.isFinite(value)&&value>0?value:0;
    var units=['B','KB','MB','GB'];
    var unitIndex=0;
    while(amount>=1000&&unitIndex<units.length-1){amount/=1000;unitIndex+=1}
    return (unitIndex===0?integerFormat:numberFormat).format(amount)+' '+units[unitIndex];
  }

  function formatRate(bytesPerSecond){
    return formatBytes(bytesPerSecond)+'/s';
  }

  function fail(message){
    if(settled)return;
    settled=true;
    status.textContent=message;
    detail.textContent='';
    progress.removeAttribute('value');
    progress.removeAttribute('aria-valuenow');
    cancelButton.disabled=true;
  }

  function safeFilename(filename){
    var value=typeof filename==='string'?filename.replace(/[^A-Za-z0-9._-]/g,'_'):'';
    return value&&value!=='.'&&value!=='..'&&value.length<=255?value:'imcodes-node-download';
  }

  function renderProgress(loaded,total){
    var elapsedSeconds=Math.max((performance.now()-startedAt)/1000,0.001);
    var rate=formatRate(loaded/elapsedSeconds);
    var percent=Math.max(0,Math.min(100,Math.round(loaded/total*100)));
    progress.value=percent;
    progress.setAttribute('value',String(percent));
    progress.setAttribute('aria-valuenow',String(percent));
    detail.textContent=percent+'% · '+formatBytes(loaded)+' / '+formatBytes(total)+' · '+rate;
  }

  function cleanupObjectUrl(){
    if(!objectUrl)return;
    URL.revokeObjectURL(objectUrl);
    objectUrl='';
  }

  function saveBlob(blob,filename){
    objectUrl=URL.createObjectURL(blob);
    var anchor=document.createElement('a');
    anchor.href=objectUrl;
    anchor.download=filename;
    anchor.rel='noopener';
    anchor.hidden=true;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(cleanupObjectUrl,60000);
  }

  if(!fragmentScrubbed){
    fail('This browser could not secure the download link.');
    return;
  }
  if(!ticket||!abiValid||fragments.getAll('ticket').length!==1){
    fail('This download link is invalid.');
    return;
  }

  if(typeof crypto==='undefined'||!crypto?.subtle){
    fail('This browser could not verify the download. Open the link over HTTPS.');
    return;
  }

  function cancel(){
    fail('Download cancelled.');
    if(xhr)xhr.abort();
  }

  function request(url,body,size){
    var post=body!==null;
    var req=new XMLHttpRequest();
    xhr=req;
    return new Promise(function(resolve,reject){
      function unavailable(){reject(new Error('request_failed'))}
      req.open(post?'POST':'GET',url,true);
      req.responseType=post?'json':'arraybuffer';
      req.withCredentials=false;
      req.timeout=post?30000:url.startsWith('/')?0:externalTimeout;
      if(post){
        req.setRequestHeader('Content-Type','application/x-www-form-urlencoded;charset=UTF-8');
        req.setRequestHeader('Cache-Control','no-store');
      }else{
        startedAt=performance.now();
        renderProgress(0,size);
        req.onprogress=function(event){
          if(settled)return;
          var total=event.lengthComputable&&event.total>0?event.total:size;
          if(event.loaded>MAX_BLOB_BYTES||total>MAX_BLOB_BYTES){req.abort();return}
          renderProgress(event.loaded,total);
        };
      }
      req.onerror=unavailable;
      req.ontimeout=unavailable;
      req.onabort=unavailable;
      req.onload=function(){
        if(req.status>=200&&req.status<300)resolve(req.response);
        else unavailable();
      };
      req.send(body);
    }).finally(function(){xhr=null});
  }

  function artifactRequestUrl(candidate){
    if(typeof candidate!=='string'||!candidate)throw new Error('invalid_artifact_url');
    var url=new URL(candidate,location.origin);
    if(url.username||url.password)throw new Error('invalid_artifact_url');
    // The payload uses the canonical server URL for CLI clients. Request the
    // signed bare-artifact token on this origin even when opened via an alias.
    if(url.pathname===originArtifactPath&&url.searchParams.has(originTokenParam)){
      return url.pathname+url.search;
    }
    if(url.protocol!=='https:')throw new Error('invalid_artifact_url');
    return url.href;
  }

  async function fetchVerifiedArtifact(payload){
    var candidates=[payload.artifactUrl,...(payload.fallbackArtifactUrls||[])];
    for(var candidate of candidates){
      if(settled)return null;
      try{
        status.textContent='Downloading installer…';
        var raw=await request(artifactRequestUrl(candidate),null,payload.sizeBytes);
        if(settled)return null;
        if(!raw||raw.byteLength!==payload.sizeBytes)continue;
        status.textContent='Verifying installer…';
        var digest=await crypto.subtle.digest('SHA-256',raw);
        var hash=Array.from(new Uint8Array(digest),function(byte){return byte.toString(16).padStart(2,'0')}).join('');
        if(hash===payload.sha256)return new Uint8Array(raw);
      }catch(_error){
        // Network/CORS, HTTP and digest failures advance to the next candidate.
      }
    }
    return null;
  }

  function assembleInstaller(bytes,trailer,signedWindows){
    var parts=[bytes,trailer];
    var size=bytes.length+trailer.length;
    if(signedWindows){
      var pe=peCodec.build(bytes.subarray(0,${WINDOWS_PE_ENROLLMENT_HEADER_BYTES}),bytes.length,trailer);
      if(!pe)throw new Error('invalid_windows_certificate_table');
      parts=[bytes.subarray(0,pe.sizeFieldOffset),pe.patchedCertificateTableSize,
        bytes.subarray(pe.sizeFieldOffset+4),pe.certificateEntry];
      size=pe.personalizedSize;
    }
    if(size>MAX_BLOB_BYTES)throw new Error('installer_too_large');
    return new Blob(parts,{type:'application/octet-stream'});
  }

  function validEnrollment(enrollment){
    if(!enrollment||typeof enrollment.serverUrl!=='string'
      ||typeof enrollment.enrollToken!=='string'||!enrollment.enrollToken
      ||(enrollment.ownerName!==undefined&&typeof enrollment.ownerName!=='string')
      ||(enrollment.withRemoteDesktop!==undefined&&typeof enrollment.withRemoteDesktop!=='boolean'))return false;
    try{
      var url=new URL(enrollment.serverUrl);
      return (url.protocol==='https:'||url.protocol==='http:')&&url.origin===enrollment.serverUrl;
    }catch(_error){return false}
  }

  async function download(body){
    try{
      var payload=await request(payloadPath,body);
      if(settled)return;
      if(!payload||payload.abiProfile!==abiProfile
        ||(payload.enrollment?.abiProfile??modernAbi)!==abiProfile){
        fail('The server returned an incompatible artifact.');
        return;
      }
      if(payload.sizeBytes>MAX_BLOB_BYTES){
        fail('Download is too large for this browser.');
        return;
      }
      var enrollment=payload.enrollment;
      if(typeof payload.artifactUrl!=='string'||!payload.artifactUrl
        ||(payload.fallbackArtifactUrls!==undefined&&!Array.isArray(payload.fallbackArtifactUrls))
        ||typeof payload.sha256!=='string'||!/^[0-9a-f]{64}$/.test(payload.sha256)
        ||!Number.isSafeInteger(payload.sizeBytes)||payload.sizeBytes<=0
        ||!validEnrollment(enrollment)){
        fail('The server returned invalid installer details.');
        return;
      }
      var trailer=encodeTrailer(enrollment);
      var filename=safeFilename(payload.filename);
      var signedWindows=Boolean(payload.windowsAuthenticodeSignerSha256)||filename.toLowerCase().endsWith('.exe');
      if(payload.sizeBytes+trailer.length>MAX_BLOB_BYTES){
        fail('Download is too large for this browser.');
        return;
      }
      var bytes=await fetchVerifiedArtifact(payload);
      if(settled)return;
      if(!bytes){
        fail('Download failed. Please request a new link.');
        return;
      }
      var blob=assembleInstaller(bytes,trailer,signedWindows);
      renderProgress(bytes.length,bytes.length);
      saveBlob(blob,filename);
      settled=true;
      status.textContent='Download complete.';
      cancelButton.disabled=true;
    }catch(_error){
      fail('Download failed. Please request a new link.');
    }
  }

  cancelButton.addEventListener('click',cancel);
  addEventListener('pagehide',function(){
    cancel();
    cleanupObjectUrl();
  },{once:true});
  var requestBody='ticket='+encodeURIComponent(ticket);
  if(abiProfile!==modernAbi)requestBody+='&'+abiField+'='+encodeURIComponent(abiProfile);
  ticket='';
  download(requestBody);
})();`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Download IM.codes node</title>
  <style nonce="${nonce}">
    :root{color-scheme:light dark;font-family:system-ui,-apple-system,sans-serif}
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101419;color:#e8edf2}
    main{width:min(34rem,calc(100vw - 2rem));padding:1.5rem;border:1px solid #33404d;border-radius:.75rem;background:#182029}
    h1{font-size:1.15rem;margin:0 0 1rem}progress{width:100%;height:.75rem}
    #download-status{margin-top:1rem;font-weight:600}#download-detail{margin-top:.4rem;color:#afbdc9;font-variant-numeric:tabular-nums}
    button{margin-top:1.25rem;padding:.5rem .8rem}button:disabled{opacity:.55}
  </style>
</head>
<body>
  <main>
    <h1>Downloading IM.codes node</h1>
    <progress id="download-progress" max="100" aria-label="Download progress"></progress>
    <div id="download-status" role="status" aria-live="polite">Preparing download…</div>
    <div id="download-detail" aria-live="polite"></div>
    <button id="download-cancel" type="button">Cancel</button>
  </main>
  <noscript>This endpoint requires JavaScript.</noscript>
  <script nonce="${nonce}">${script}</script>
</body>
</html>`;
}
