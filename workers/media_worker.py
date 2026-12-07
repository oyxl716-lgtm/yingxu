"""Local speech recognition and editable Jianying export. JSON lines protocol."""
import sys, os, json, time, uuid, shutil, subprocess, importlib.util, re
from pathlib import Path
if hasattr(sys.stdin,'reconfigure'):sys.stdin.reconfigure(encoding='utf-8',errors='replace')
if hasattr(sys.stdout,'reconfigure'):sys.stdout.reconfigure(encoding='utf-8',errors='replace')
if hasattr(sys.stderr,'reconfigure'):sys.stderr.reconfigure(encoding='utf-8',errors='replace')

def emit(kind, **payload):
    print(json.dumps(dict(type=kind, **payload), ensure_ascii=False), flush=True)

def model_paths(req=None):
    req=req or {}
    roots=[]
    for candidate in (req.get('bundledModelsDir'),req.get('modelsDir'),str(Path.home()/'.cache/huggingface/hub')):
        if candidate:
            p=Path(candidate)
            if p.exists() and p not in roots:roots.append(p)
    found={}
    for name in ('tiny','small','large-v3'):
        for root in roots:
            snap=next((root/f'models--Systran--faster-whisper-{name}'/'snapshots').glob('*/model.bin'),None)
            if snap:found[name]=str(snap.parent);break
            direct=root/name/'model.bin'
            if direct.exists():found[name]=str(direct.parent);break
    return found

def clip_model_path(req=None):
    req=req or {}
    roots=[]
    for candidate in (req.get('bundledModelsDir'),req.get('modelsDir'),str(Path.home()/'.cache/huggingface/hub')):
        if candidate:
            p=Path(candidate)
            if p.exists() and p not in roots:roots.append(p)
    for root in roots:
        direct=root/'chinese-clip-vit-base-patch16'
        if (direct/'onnx/model_quantized.onnx').exists() and (direct/'tokenizer.json').exists():
            return direct
        snap=next((root/'models--Xenova--chinese-clip-vit-base-patch16'/'snapshots').glob('*/onnx/model_quantized.onnx'),None)
        if snap and (snap.parent.parent/'tokenizer.json').exists():
            return snap.parent.parent
    return None

def status(req=None):
    req=req or {}
    found=model_paths(req)
    ffmpeg_ok=bool((req.get('ffmpeg') and Path(req['ffmpeg']).exists()) or shutil.which('ffmpeg'))
    return dict(asr=bool(importlib.util.find_spec('faster_whisper')),
                draft=bool(importlib.util.find_spec('pyJianYingDraft')),
                clip=bool(importlib.util.find_spec('onnxruntime') and importlib.util.find_spec('tokenizers') and clip_model_path(req)),
                ffmpeg=ffmpeg_ok,
                models=list(found),
                missingModels=[n for n in ('tiny','small','large-v3') if n not in found],
                workerMode='bundled' if getattr(sys,'frozen',False) else 'python',
                python=sys.executable)

def download_model(req):
    import urllib.request
    name=req.get('model','small')
    if name not in ('tiny','small','large-v3'):raise ValueError('不支持的识别模型。')
    dest=Path(req.get('modelsDir') or (Path.home()/'.cache/huggingface/hub'))
    dest.mkdir(parents=True,exist_ok=True)
    os.environ.pop('HF_HUB_OFFLINE',None)
    emit('progress',progress=0.05,label=f'正在连接模型源并准备下载 {name}')
    endpoint=os.environ.get('HF_ENDPOINT')
    if not endpoint:
        try:
            urllib.request.urlopen('https://huggingface.co',timeout=3)
            endpoint='https://huggingface.co'
        except Exception:
            endpoint='https://hf-mirror.com'
    emit('progress',progress=0.2,label=f'正在下载 {name} 语音模型（首次下载可能需要数分钟）')
    from huggingface_hub import snapshot_download
    try:
        snapshot_download(repo_id=f'Systran/faster-whisper-{name}',cache_dir=str(dest),local_files_only=False,endpoint=endpoint)
    except Exception:
        if endpoint!='https://hf-mirror.com':
            emit('progress',progress=0.25,label=f'正在切换镜像源下载 {name} 模型')
            snapshot_download(repo_id=f'Systran/faster-whisper-{name}',cache_dir=str(dest),local_files_only=False,endpoint='https://hf-mirror.com')
        else:
            raise
    emit('progress',progress=1.0,label=f'{name} 模型下载完成')
    return status(req)

def transcribe(req):
    os.environ['HF_HUB_OFFLINE']='1'
    handles=[]
    cuda_roots=[
        Path(sys.prefix)/'Lib/site-packages/nvidia',
        Path(sys.prefix)/'nvidia',
        Path(sys.executable).parent/'_internal/nvidia',
        Path('C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA'),
    ]
    local_py=Path(os.environ.get('LOCALAPPDATA') or (Path.home()/'AppData/Local'))/'Programs/Python'
    if local_py.exists():
        cuda_roots.extend(local_py.glob('*/Lib/site-packages/nvidia'))
    for p in cuda_roots:
        if p.exists():
            for folder in p.glob('*/bin'):
                if os.name=='nt': handles.append(os.add_dll_directory(str(folder)))
                os.environ['PATH']=str(folder)+os.pathsep+os.environ.get('PATH','')
    from faster_whisper import WhisperModel
    paths=model_paths(req);name=req.get('model','small')
    if name not in paths: raise ValueError(f'本机没有 {name} 识别模型，请在“工具与设置 → 语音识别”中先点击下载模型。')
    file=Path(req['path']);duration=float(req['duration'])
    emit('progress',progress=0,label='正在加载本地识别模型')
    device=req.get('device','auto')
    checkpoint_path=Path(req['checkpointPath']) if req.get('checkpointPath') else None
    offset=float(req.get('offset') or 0)
    def run_with(target):
        compute='int8_float16' if target=='cuda' else 'int8'
        kwargs=dict(device=target,compute_type=compute)
        if target=='cpu':kwargs['cpu_threads']=6
        model=WhisperModel(paths[name],**kwargs)
        segments,_=model.transcribe(str(file),language='zh',beam_size=5,word_timestamps=True,
            vad_filter=False,condition_on_previous_text=False)
        rows=[]
        cp=None
        if checkpoint_path and target=='cuda' and offset==0:
            checkpoint_path.parent.mkdir(parents=True,exist_ok=True)
            cp=checkpoint_path.open('w',encoding='utf-8')
        try:
            for segment in segments:
                row=dict(start=round(segment.start+offset,3),end=round(min(duration,segment.end+offset),3),text=segment.text.strip(),
                    words=[dict(start=round(w.start+offset,3),end=round(w.end+offset,3),text=w.word) for w in segment.words or []])
                rows.append(row)
                if cp:
                    cp.write(json.dumps(row,ensure_ascii=False)+'\n')
                    cp.flush()
                prog=min(.99,(segment.end+offset)/max(.01,duration))
                sec_done=int(segment.end+offset)
                emit('progress',progress=prog,label=f'已识别 {sec_done//60:02}:{sec_done%60:02}')
            if cp:
                cp.write(json.dumps(dict(__complete__=True),ensure_ascii=False)+'\n')
                cp.flush()
        finally:
            if cp:
                cp.close()
        return dict(segments=rows,model=name,device=target)

    if device=='cuda':
        try:return run_with('cuda')
        except Exception as exc:raise ValueError(f'显卡识别不可用，请选择自动或 CPU：{exc}') from exc
    if device=='auto':
        try:return run_with('cuda')
        except Exception:
            emit('progress',progress=0,label='显卡推理不可用，正在切换为 CPU 识别')
    return run_with('cpu')

def scenes(req):
    """Detect visual cuts independently of the ASR index; keep all source coverage."""
    duration=float(req['duration'])
    emit('progress',progress=0,label='正在检测原片镜头边界')
    proc=subprocess.run([req['ffmpeg'],'-hide_banner','-loglevel','info','-i',req['path'],
        '-an','-vf',"scale=320:-2,fps=6,select='gt(scene,0.14)',showinfo",'-f','null','-'],
        stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,check=True,
        creationflags=0x08000000 if os.name=='nt' else 0,timeout=max(180,duration))
    points=[0.0]
    for match in re.finditer(r'pts_time:([0-9.]+)',proc.stderr.decode('utf-8',errors='replace')):
        point=float(match.group(1))
        if point-points[-1]>=0.5 and point<duration-0.5:points.append(point)
    points.append(duration)
    result=[]
    for a,b in zip(points,points[1:]):
        # Long static dialogue scenes also need multiple temporal references.
        start=a
        while b-start>16:
            result.append(dict(start=start,end=start+12));start+=12
        result.append(dict(start=start,end=b))
    return dict(scenes=result)

_CLIP_RUNTIME={}
_CLIP_INDEX_CACHE={}

def ensure_clip_model(req=None):
    existing=clip_model_path(req)
    if existing:return existing
    if req and req.get('autoDownload') is False:
        raise RuntimeError('未找到本地 Chinese-CLIP 画面检索模型。')
    import urllib.request
    req=req or {}
    dest_root=Path(req.get('modelsDir') or (Path.home()/'.cache/huggingface/hub'))
    target=dest_root/'chinese-clip-vit-base-patch16'
    (target/'onnx').mkdir(parents=True,exist_ok=True)
    files=['config.json','preprocessor_config.json','tokenizer.json','tokenizer_config.json','vocab.txt','special_tokens_map.json','onnx/model_quantized.onnx']
    emit('progress',progress=0.02,label='首次匹配正在下载开源画面理解模型（Chinese-CLIP，约 182 MB）')
    for idx,rel in enumerate(files):
        out=target/rel
        if out.exists() and out.stat().st_size>64:continue
        tmp=out.with_suffix(out.suffix+'.part')
        ok=False;last_err=None
        for host in ('https://huggingface.co','https://hf-mirror.com'):
            url=f'{host}/Xenova/chinese-clip-vit-base-patch16/resolve/main/{rel}'
            try:
                r=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0'})
                with urllib.request.urlopen(r,timeout=60) as resp,tmp.open('wb') as f:
                    shutil.copyfileobj(resp,f,1024*256)
                tmp.replace(out)
                ok=True;break
            except Exception as exc:
                last_err=exc
                try:tmp.unlink(missing_ok=True)
                except Exception:pass
        if not ok:
            raise RuntimeError(f'下载 Chinese-CLIP 模型文件 {rel} 失败：{last_err}')
        emit('progress',progress=0.02+0.16*(idx+1)/len(files),label=f'下载画面理解模型（{idx+1}/{len(files)}）')
    return target

def _get_clip_runtime(model_dir):
    key=str(model_dir)
    if key in _CLIP_RUNTIME:return _CLIP_RUNTIME[key]
    import onnxruntime as ort
    from tokenizers import Tokenizer
    sess_opts=ort.SessionOptions()
    sess_opts.intra_op_num_threads=max(2,min(8,(os.cpu_count() or 4)))
    sess=ort.InferenceSession(str(Path(model_dir)/'onnx/model_quantized.onnx'),sess_options=sess_opts,providers=['CPUExecutionProvider'])
    tok=Tokenizer.from_file(str(Path(model_dir)/'tokenizer.json'))
    tok.enable_padding(pad_id=0)
    tok.enable_truncation(max_length=52)
    _CLIP_RUNTIME[key]=(sess,tok)
    return sess,tok

def _scene_for_time(scenes,t):
    lo,hi=0,len(scenes)-1
    while lo<=hi:
        mid=(lo+hi)//2
        sc=scenes[mid]
        if t<sc['start']:hi=mid-1
        elif t>=sc['end']:lo=mid+1
        else:return int(sc.get('id',mid))
    return int(scenes[-1].get('id',len(scenes)-1)) if scenes else 0

def clip_index(req):
    import av,numpy as np
    from PIL import Image
    model_dir=ensure_clip_model(req)
    sess,_tok=_get_clip_runtime(model_dir)
    video_path=req['path']
    duration=float(req['duration'])
    scenes=req.get('scenes') or []
    out_path=Path(req['output'])
    out_path.parent.mkdir(parents=True,exist_ok=True)

    emit('progress',progress=0.05,label='正在读取原片关键帧以建立视觉向量索引')
    frames=[]
    covered_scenes=set()
    container=av.open(video_path)
    try:
        stream=container.streams.video[0]
        stream.thread_type='AUTO'
        stream.codec_context.skip_frame='NONKEY'
        last_t=-999.0
        min_gap=max(1.5,duration/900.0)
        for dec in container.decode(stream):
            t=float(dec.time) if dec.time is not None else 0.0
            if t<0 or t>=duration:continue
            if t-last_t<min_gap:continue
            last_t=t
            sc_id=_scene_for_time(scenes,t) if scenes else int(t/10)
            covered_scenes.add(sc_id)
            img=dec.to_image().resize((224,224),Image.BILINEAR)
            arr=np.asarray(img,dtype=np.float32)/255.0
            frames.append((t,sc_id,arr.transpose(2,0,1)))
            if len(frames)%40==0:
                emit('progress',progress=min(0.45,0.05+0.40*(t/max(1.0,duration))),label=f'正在抽帧 {int(t//60):02}:{int(t%60):02}')

        # Fill any physical shot >= 1.2s missed between GOP keyframes so short actions stay indexed.
        stream.codec_context.skip_frame='DEFAULT'
        tb=float(stream.time_base)
        missing=[sc for sc in scenes if int(sc.get('id',-1)) not in covered_scenes and (sc['end']-sc['start'])>=1.2]
        budget=max(0,1100-len(frames))
        if len(missing)>budget and budget>0:
            step=len(missing)/budget
            missing=[missing[int(i*step)] for i in range(budget)]
        for sc in missing[:budget]:
            mid=max(0.0,min(duration-0.05,(sc['start']+sc['end'])*0.5))
            pts=int(mid/tb)
            try:
                container.seek(pts,any_frame=False,backward=True,stream=stream)
                picked=None
                for dec in container.decode(stream):
                    picked=dec
                    if dec.time is None or dec.time>=mid-0.04:break
                if picked is not None:
                    img=picked.to_image().resize((224,224),Image.BILINEAR)
                    arr=np.asarray(img,dtype=np.float32)/255.0
                    frames.append((mid,int(sc.get('id',0)),arr.transpose(2,0,1)))
            except Exception:
                pass
    finally:
        container.close()

    if not frames:
        raise RuntimeError('未能从原片解码出任何有效画面帧。')
    frames.sort(key=lambda x:x[0])
    times=np.array([x[0] for x in frames],dtype=np.float32)
    scene_ids=np.array([x[1] for x in frames],dtype=np.int32)
    imgs=[x[2] for x in frames]

    mean=np.array([0.48145466,0.4578275,0.40821073],dtype=np.float32).reshape(1,3,1,1)
    std=np.array([0.26862954,0.26130258,0.27577711],dtype=np.float32).reshape(1,3,1,1)
    dummy_ids=np.array([[101,102]],dtype=np.int64)
    dummy_mask=np.array([[1,1]],dtype=np.int64)
    embs=[]
    batch_size=24
    total=len(imgs)
    for i in range(0,total,batch_size):
        batch=(np.stack(imgs[i:i+batch_size])-mean)/std
        out=sess.run(['image_embeds'],{'input_ids':dummy_ids,'attention_mask':dummy_mask,'pixel_values':batch})[0]
        embs.append(out)
        if i==0 or (i+batch_size)>=total or ((i//batch_size)%3==0):
            emit('progress',progress=0.45+0.53*min(1.0,(i+batch_size)/total),label=f'正在建立画面语义向量 {min(total,i+batch_size)} / {total}')
    img_emb=np.vstack(embs).astype(np.float32)
    norms=np.linalg.norm(img_emb,axis=1,keepdims=True)
    img_emb=img_emb/np.maximum(norms,1e-8)

    tmp=out_path.with_suffix('.tmp.npz')
    np.savez_compressed(str(tmp),times=times,scene_ids=scene_ids,embeddings=img_emb.astype(np.float16))
    tmp.replace(out_path)
    _CLIP_INDEX_CACHE.pop(str(out_path),None)
    return dict(output=str(out_path),count=int(len(times)),duration=duration,dim=int(img_emb.shape[1]))

def _load_clip_npz(index_path):
    p=str(index_path)
    st=Path(p).stat()
    cached=_CLIP_INDEX_CACHE.get(p)
    if cached and cached[0]==st.st_mtime_ns:return cached[1]
    import numpy as np
    with np.load(p) as data:
        payload=(data['times'].astype(np.float32),data['scene_ids'].astype(np.int32),data['embeddings'].astype(np.float32))
    if len(_CLIP_INDEX_CACHE)>8:_CLIP_INDEX_CACHE.clear()
    _CLIP_INDEX_CACHE[p]=(st.st_mtime_ns,payload)
    return payload

def clip_query(req):
    import numpy as np
    model_dir=ensure_clip_model(req)
    sess,tok=_get_clip_runtime(model_dir)
    queries=[str(q or '').strip() for q in (req.get('queries') or [])]
    if not queries:return dict(matches=[])
    entries=req.get('indexes') or []
    all_times=[];all_scenes=[];all_embs=[];all_sources=[]
    for ent in entries:
        p=ent.get('path')
        if not p or not Path(p).exists():continue
        offset=float(ent.get('offset') or 0.0)
        scene_offset=int(ent.get('sceneOffset') or 0)
        src_idx=int(ent.get('sourceIndex') or 0)
        times,sc_ids,embs=_load_clip_npz(p)
        all_times.append(times+offset)
        all_scenes.append(sc_ids+scene_offset)
        all_embs.append(embs)
        all_sources.append(np.full(len(times),src_idx,dtype=np.int32))
    if not all_embs:return dict(matches=[[] for _ in queries])

    v_times=np.concatenate(all_times)
    v_scenes=np.concatenate(all_scenes)
    v_embs=np.vstack(all_embs)
    v_sources=np.concatenate(all_sources)

    dummy_px=np.zeros((1,3,224,224),dtype=np.float32)
    q_embs=[]
    for i in range(0,len(queries),32):
        chunk=[q if q else '画面' for q in queries[i:i+32]]
        encs=tok.encode_batch(chunk)
        q_ids=np.array([x.ids for x in encs],dtype=np.int64)
        q_mask=np.array([x.attention_mask for x in encs],dtype=np.int64)
        out=sess.run(['text_embeds'],{'input_ids':q_ids,'attention_mask':q_mask,'pixel_values':dummy_px})[0]
        q_embs.append(out.astype(np.float32))
    q_mat=np.vstack(q_embs)
    q_mat=q_mat/np.maximum(np.linalg.norm(q_mat,axis=1,keepdims=True),1e-8)

    sims=q_mat@v_embs.T
    top_k=max(1,min(12,int(req.get('topK') or 6)))
    min_sep=float(req.get('minSeparation') or 14.0)
    duration=float(req.get('duration') or (float(v_times.max())+5.0 if len(v_times) else 0.0))

    results=[]
    for qi,q in enumerate(queries):
        if not q:
            results.append(dict(ranges=[],sceneScores={}))
            continue
        row=sims[qi]
        order=np.argsort(-row)
        picks=[]
        for idx in order:
            t=float(v_times[idx])
            if all(abs(t-p['bestTime'])>=min_sep for p in picks):
                picks.append(dict(
                    bestTime=round(t,2),
                    start=round(max(0.0,t-12.0),1),
                    end=round(min(duration,t+14.0),1),
                    score=round(float(row[idx]),4),
                    sceneId=int(v_scenes[idx]),
                    sourceIndex=int(v_sources[idx]),
                ))
                if len(picks)>=top_k:break
        scene_scores={}
        for idx in order[:80]:
            sid=str(int(v_scenes[idx]))
            sc_val=round(float(row[idx]),4)
            if sid not in scene_scores or sc_val>scene_scores[sid]:
                scene_scores[sid]=sc_val
        results.append(dict(ranges=picks,sceneScores=scene_scores))
    return dict(matches=results)

def sheet(req):
    from PIL import Image,ImageDraw,ImageFont
    frames=req['frames'];columns=min(4,max(1,len(frames)));w,h=480,270;label=34
    image=Image.new('RGB',(columns*w,((len(frames)+columns-1)//columns)*(h+label)),'#111111')
    draw=ImageDraw.Draw(image)
    font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18) if os.name=='nt' else ImageFont.load_default()
    video_path=req.get('videoPath')
    containers={}
    try:
        for i,frame in enumerate(frames):
            x=i%columns*w;y=i//columns*(h+label)
            if frame.get('path'):
                with Image.open(frame['path']) as source:
                    image.paste(source.resize((w,h)),(x,y))
            else:
                vp=frame.get('videoPath') or video_path
                if not vp:
                    raise RuntimeError('Missing videoPath for frame decode')
                vp_key=str(vp)
                if vp_key not in containers:
                    import av
                    c=av.open(vp_key)
                    st=c.streams.video[0]
                    st.thread_type='AUTO'
                    containers[vp_key]=(c,st)
                container,stream=containers[vp_key]
                target_t=max(0.0,float(frame.get('time') or 0.0))
                pts=int(target_t/float(stream.time_base))
                container.seek(pts,any_frame=False,backward=True,stream=stream)
                picked=None
                for dec in container.decode(stream):
                    picked=dec
                    if dec.time is None or dec.time>=target_t-0.04:
                        break
                if picked is not None:
                    pil_img=picked.to_image()
                    image.paste(pil_img.resize((w,h)),(x,y))
            draw.text((x+6,y+h+5),str(frame.get('label','')),fill='white',font=font)
    finally:
        for c,_st in containers.values():
            try:c.close()
            except Exception:pass
    Path(req['output']).parent.mkdir(parents=True,exist_ok=True)
    image.save(req['output'],quality=88)
    return dict(path=req['output'])

def draft(req):
    import pyJianYingDraft as jy
    from PIL import Image
    project=req['project'];root=Path(req['folder']);root.mkdir(parents=True,exist_ok=True)
    stamp=time.strftime('%m%d_%H%M%S')
    custom=str(req.get('draftName') or '').strip()
    if custom:
        base=''.join(c if c not in '<>:"/\\|?*' else '_' for c in custom).strip('. ')[:80] or '映序项目'
        name=base;idx=2
        while (root/name).exists() and idx<100:
            name=f'{base}_{idx}';idx+=1
        if (root/name).exists():
            name=f'{base}_{stamp}'
    else:
        safe=''.join(c if c not in '<>:"/\\|?*' else '_' for c in project['name']).strip('. ')[:70] or '映序项目'
        name=f'{safe}_映序_{stamp}_{uuid.uuid4().hex[:4]}'
    dest=root/name
    fps=30
    ratio=project['settings'].get('ratio','16:9')
    if ratio=='9:16':width,height=1080,1920
    elif ratio=='4:3':width,height=1440,1080
    else:width,height=1920,1080
    uniform=project['settings'].get('uniformScale',True) is not False
    base_scale=float(project['settings'].get('scale',100) or 100)
    sx=(base_scale if uniform else float(project['settings'].get('scaleX',base_scale) or base_scale))/100.0
    sy=(base_scale if uniform else float(project['settings'].get('scaleY',base_scale) or base_scale))/100.0
    tx=float(project['settings'].get('posX',0) or 0)/(width/2.0)
    ty=float(project['settings'].get('posY',0) or 0)/(height/2.0)
    has_clip_transform=abs(sx-1.0)>1e-4 or abs(sy-1.0)>1e-4 or abs(tx)>1e-5 or abs(ty)>1e-5
    script=jy.DraftFolder(str(root)).create_draft(name,width,height,fps)
    def us(seconds):return round(seconds*1e6)
    def tr(start,duration):return jy.Timerange(us(start),us(start+duration)-us(start))
    script.add_track(jy.TrackType.video,'原片画面',absolute_index=0)
    script.add_track(jy.TrackType.audio,'独立声音',absolute_index=0)
    source_list=project.get('sources') or ([project['source']] if project.get('source') else [])
    source_meta={os.path.normcase(os.path.normpath(s['path'])):s for s in source_list if s.get('path')}
    materials={}
    def get_video_material(clip):
        sp=clip.get('sourcePath') or project['source']['path']
        key=os.path.normcase(os.path.normpath(sp))
        if key not in materials:
            materials[key]=jy.VideoMaterial(sp)
        return sp,source_meta.get(key,project['source']),materials[key]
    audio=project['settings']['audio'];cursor=0;cursor_frames=0;voice_frames=0
    segmented=audio=='story' or audio=='voice' and any(c.get('audioRole')=='original' for c in project['clips'])
    voice=jy.AudioMaterial(project['voice']['path']) if segmented and project.get('voice') else None
    if audio=='story':script.add_track(jy.TrackType.audio,'原片对白',absolute_index=1)
    pending_video=None
    pending_audio=None
    clip_cfg=jy.ClipSettings(scale_x=sx,scale_y=sy,transform_x=tx,transform_y=ty) if has_clip_transform else None
    def flush_video():
        nonlocal pending_video
        if not pending_video:return
        pv=pending_video
        vseg=jy.VideoSegment(pv['source'],jy.Timerange(pv['start_us'],pv['seg_dur']),
            source_timerange=jy.Timerange(pv['source_us'],min(pv['v_dur'],pv['source'].duration-pv['source_us'])),
            speed=None,volume=1 if audio=='source' else 0,clip_settings=clip_cfg)
        vseg.uniform_scale=uniform
        script.add_segment(vseg,'原片画面')
        pending_video=None
    def flush_audio():
        nonlocal pending_audio
        if not pending_audio:return
        pa=pending_audio
        script.add_segment(jy.AudioSegment(voice,jy.Timerange(pa['start_us'],pa['length']),source_timerange=jy.Timerange(pa['voice_us'],pa['length'])),'独立声音')
        pending_audio=None
    try:
        for i,clip in enumerate(project['clips']):
            src_path,src_info,source=get_video_material(clip)
            frames=clip['durationFrames'] if isinstance(clip.get('durationFrames'),int) and clip['durationFrames']>0 else max(1,int((clip['end']-clip['start'])*fps+0.5))
            src_frames=max(1,int((clip['end']-clip['start'])*fps+0.5))
            start_us=round(cursor_frames*1e6/fps);end_us=round((cursor_frames+frames)*1e6/fps)
            seg_dur=end_us-start_us
            source_us=round(int(clip['start']*fps+0.5)*1e6/fps)
            if source_us>=source.duration:source_us=max(0,source.duration-1)
            src_dur_us=min(round(src_frames*1e6/fps),source.duration-source_us)
            v_dur=seg_dur if frames==src_frames else src_dur_us
            original=clip.get('audioRole')=='original'
            sent_id=clip.get('sentenceId')
            can_merge_video=(
                pending_video is not None and not original and not pending_video['original']
                and sent_id is not None and pending_video['sentenceId']==sent_id
                and os.path.normcase(os.path.normpath(pending_video['src_path']))==os.path.normcase(os.path.normpath(src_path))
                and not pending_video['stretched'] and frames==src_frames
                and pending_video['start_us']+pending_video['seg_dur']==start_us
                and abs((pending_video['source_us']+pending_video['v_dur'])-source_us)<=35000
                and pending_video['source_us']+pending_video['v_dur']+v_dur<=source.duration
            )
            if can_merge_video:
                pending_video['seg_dur']+=seg_dur
                pending_video['v_dur']+=v_dur
            else:
                flush_video()
                pending_video=dict(
                    source=source,src_path=src_path,start_us=start_us,seg_dur=seg_dur,
                    source_us=source_us,v_dur=v_dur,original=original,
                    sentenceId=sent_id,stretched=(frames!=src_frames)
                )
            if audio=='story' and original and src_info.get('hasAudio'):
                flush_audio()
                media=dest/'素材';media.mkdir(exist_ok=True)
                sound=media/f'原片对白-{i+1:03d}.wav'
                subprocess.run([req['ffmpeg'],'-hide_banner','-loglevel','error','-y','-ss',str(clip['start']),
                    '-i',src_path,'-vn','-af','apad','-t',str(frames/fps+0.015),'-c:a','pcm_s16le','-ar','48000','-ac','2',str(sound)],
                    check=True,creationflags=0x08000000 if os.name=='nt' else 0)
                mat=jy.AudioMaterial(str(sound))
                a_dur=min(seg_dur,mat.duration)
                script.add_segment(jy.AudioSegment(mat,jy.Timerange(start_us,a_dur),source_timerange=jy.Timerange(0,a_dur)),'原片对白')
            elif segmented and not original and voice:
                voice_us=round(voice_frames*1e6/fps)
                length=min(seg_dur,voice.duration-voice_us)
                if length>0:
                    if (pending_audio is not None
                        and pending_audio['start_us']+pending_audio['length']==start_us
                        and pending_audio['voice_us']+pending_audio['length']==voice_us):
                        pending_audio['length']+=length
                    else:
                        flush_audio()
                        pending_audio=dict(start_us=start_us,voice_us=voice_us,length=length)
            if not original:voice_frames+=frames
            cursor_frames+=frames;cursor=cursor_frames/fps
            emit('progress',progress=(i+1)/len(project['clips'])*.7,label=f'写入镜头 {i+1} / {len(project["clips"])}')
        flush_video()
        flush_audio()
        if audio=='voice' and not segmented and project.get('voice'):
            voice=jy.AudioMaterial(project['voice']['path'])
            length=min(us(cursor),voice.duration)
            if length>0:script.add_segment(jy.AudioSegment(voice,jy.Timerange(0,length)),'独立声音')
        if project['settings']['blackBar']:
            media=dest/'素材';media.mkdir(exist_ok=True)
            im=Image.new('RGBA',(width,height));im.paste((0,0,0,255),(0,height-project['settings']['barHeight'],width,height))
            im.save(media/'底部遮挡.png')
            script.add_track(jy.TrackType.video,'底部黑条',absolute_index=1)
            script.add_segment(jy.VideoSegment(jy.VideoMaterial(str(media/'底部遮挡.png')),tr(0,cursor)),'底部黑条')
        draft_id=str(uuid.uuid4()).upper();now=time.time_ns()//1000
        script.content.update(id=draft_id,name=name,create_time=now//1000000,update_time=now//1000000)
        script.save()
        data=json.loads((dest/'draft_content.json').read_text(encoding='utf-8'))
        data['canvas_config']['ratio']=project['settings']['ratio']
        (dest/'draft_content.json').write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')
        shutil.copy2(dest/'draft_content.json',dest/'draft_content.json.bak')
        meta=json.loads((dest/'draft_meta_info.json').read_text(encoding='utf-8'))
        import_ts=int(time.time())
        library=[dict(ai_group_type='',create_time=-1,duration=source.duration,enter_from=0,extra_info=source.material_name,
            file_Path=Path(source.path).as_posix(),height=source.height,id=source.material_id,import_time=import_ts,
            import_time_ms=import_ts*1000,item_source=1,md5='',metetype=source.material_type,
            roughcut_time_range=dict(duration=source.duration,start=0),sub_time_range=dict(duration=-1,start=-1),
            type=0,width=source.width)]
        if voice is not None:
            library.append(dict(ai_group_type='',create_time=-1,duration=voice.duration,enter_from=0,extra_info=voice.material_name,
                file_Path=Path(voice.path).as_posix(),height=0,id=voice.material_id,import_time=import_ts,
                import_time_ms=import_ts*1000,item_source=1,md5='',metetype='music',
                roughcut_time_range=dict(duration=voice.duration,start=0),sub_time_range=dict(duration=-1,start=-1),
                type=0,width=0))
        groups=meta.get('draft_materials') or [dict(type=0,value=[])]
        target_group=next((g for g in groups if g.get('type')==0),None)
        if target_group is None:
            target_group=dict(type=0,value=[])
            groups.insert(0,target_group)
        target_group['value']=library
        meta.update(draft_id=draft_id,draft_name=name,draft_fold_path=dest.as_posix(),draft_root_path=str(root),
            draft_cover=(dest/'draft_cover.jpg').as_posix(),draft_json_file=(dest/'draft_content.json').as_posix(),
            draft_materials=groups,tm_draft_create=now,tm_draft_modified=now,tm_duration=us(cursor))
        (dest/'draft_meta_info.json').write_text(json.dumps(meta,ensure_ascii=False),encoding='utf-8')
        subprocess.run([req['ffmpeg'],'-hide_banner','-loglevel','error','-y','-ss',str(project['clips'][0]['start']),
            '-i',project['source']['path'],'-frames:v','1','-vf','scale=480:-2',str(dest/'draft_cover.jpg')],check=True,creationflags=0x08000000 if os.name=='nt' else 0)
        assert not data['materials'].get('texts'), 'No subtitle or flower-text tracks should exist'
        for track in data['tracks']:
            end=0
            for seg in track['segments']:
                t=seg['target_timerange'];assert t['start']>=end
                end=t['start']+t['duration'];assert end<=us(cursor)+2
        (dest/'使用说明.txt').write_text('画面和声音可继续编辑；黑条独立分轨。\n不包含字幕或开头花字；短字幕与证据表另附在同目录。\n原片和配音引用原始路径，请勿移动。\n剪映新版对第三方草稿的兼容情况需在打开后确认。\n',encoding='utf-8-sig')
        def fmt_srt_time(sec):
            ms=max(0,int(round(sec*1000)))
            h,rem=divmod(ms,3600000);m,rem=divmod(rem,60000);s,ms=divmod(rem,1000)
            return f'{h:02d}:{m:02d}:{s:02d},{ms:03d}'
        import csv
        match_by_id={m['id']:m for m in (project.get('matches') or []) if m.get('id')}
        srt_lines=[];srt_idx=1;t_cur=0.0
        csv_rows=[['序号','类型','原片文件','原片开始(s)','原片结束(s)','成片时长(s)','证据等级','时长方式','文案/台词']]
        for idx_c,c in enumerate(project['clips'],1):
            c_frames=c['durationFrames'] if isinstance(c.get('durationFrames'),int) and c['durationFrames']>0 else max(1,int((c['end']-c['start'])*fps+0.5))
            c_dur=c_frames/fps
            m_info=match_by_id.get(c.get('matchId')) if c.get('matchId') else None
            text_line=(m_info.get('text') if m_info else c.get('label')) or ''
            sp=c.get('sourcePath') or project['source']['path']
            csv_rows.append([idx_c,'原画' if c.get('audioRole')=='original' else '旁白',Path(sp).name,f"{c['start']:.2f}",f"{c['end']:.2f}",f"{c_dur:.2f}",c.get('evidence') or ('direct' if c.get('audioRole')=='original' else ''),c.get('durationMethod') or ('slow' if c.get('speed') else 'normal'),text_line])
            if c.get('audioRole')!='original' and text_line.strip():
                srt_lines.append(f"{srt_idx}\n{fmt_srt_time(t_cur)} --> {fmt_srt_time(t_cur+c_dur)}\n{text_line.strip()}\n")
                srt_idx+=1
            t_cur+=c_dur
        if srt_lines:
            (dest/'短字幕.srt').write_text('\n'.join(srt_lines),encoding='utf-8-sig')
        with (dest/'时间线核对表.csv').open('w',encoding='utf-8-sig',newline='') as f:
            csv.writer(f).writerows(csv_rows)
        return dict(path=str(dest),id=draft_id,name=name,duration=cursor,clipCount=len(project['clips']))
    except Exception:
        # Only remove our newly created incomplete draft, never existing drafts.
        if dest.parent.resolve()==root.resolve() and dest.name==name:shutil.rmtree(dest,ignore_errors=True)
        raise

if __name__=='__main__':
    if len(sys.argv)>=2 and sys.argv[1]=='--stdio':
        while True:
            raw=sys.stdin.buffer.readline()
            if not raw:break
            line=raw.decode('utf-8').strip()
            if not line:continue
            req_id=None
            try:
                request=json.loads(line)
                req_id=request.get('id')
                res={'status':status,'asr':transcribe,'download_model':download_model,'draft':draft,'scenes':scenes,'sheet':sheet,'clip_index':clip_index,'clip_query':clip_query}[request['action']](request)
                sys.stdout.buffer.write((json.dumps({'id':req_id,'result':res},ensure_ascii=False)+'\n').encode('utf-8'))
                sys.stdout.buffer.flush()
            except Exception as exc:
                sys.stdout.buffer.write((json.dumps({'id':req_id,'error':str(exc)},ensure_ascii=False)+'\n').encode('utf-8'))
                sys.stdout.buffer.flush()
    else:
        try:
            request=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
            result={'status':status,'asr':transcribe,'download_model':download_model,'draft':draft,'scenes':scenes,'sheet':sheet,'clip_index':clip_index,'clip_query':clip_query}[request['action']](request)
            emit('result',result=result)
        except Exception as exc:
            emit('error',error=str(exc));sys.exit(1)
