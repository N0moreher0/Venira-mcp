"""Fine-tune PP-OCRv6 small rec for Vietnamese + English screen text. Run on Colab GPU.
python train_colab.py --smoke   (quick end-to-end check)
python train_colab.py --quick   (40k images x 3 epochs trial)
python train_colab.py           (full run)
Mount Drive first (from google.colab import drive; drive.mount('/content/drive')): checkpoints are copied to
MyDrive/venira_ocr/<mode> and the same command resumes from them on a new runtime.
"""
import argparse, os, random, subprocess as sp, sys, unicodedata, glob, zipfile, shutil, threading, time
os.environ["USE_TORCH"]="0"  # paddle-gpu breaks Colab torch; datasets must not import it
ap=argparse.ArgumentParser(); ap.add_argument("--smoke",action="store_true"); ap.add_argument("--quick",action="store_true"); A=ap.parse_args()
MODE="smoke" if A.smoke else "quick" if A.quick else "full"; SUF="" if MODE=="full" else "_"+MODE
W="/content/ocr"; R=W+"/PaddleOCR"; D=W+"/data"+SUF; OUT=W+"/out"+SUF
os.makedirs(D+"/img",exist_ok=True); os.makedirs(OUT,exist_ok=True)
def sh(c,cwd=None): print("+",c,flush=True); sp.run(c,shell=True,check=True,cwd=cwd)
sh("nvidia-smi")

# Drive backup: checkpoints survive a lost runtime
DRIVE="/content/drive/MyDrive"
KEEP=DRIVE+"/venira_ocr/"+MODE if os.path.isdir(DRIVE) else None
if not KEEP and not A.smoke: sys.exit("Google Drive is not mounted: run drive.mount('/content/drive') in a cell first")
if KEEP: os.makedirs(KEEP,exist_ok=True)
def backup(min_age=20):
    if not KEEP: return
    for f in glob.glob(OUT+"/latest.*")+glob.glob(OUT+"/best_accuracy.*")+[OUT+"/train.log"]:
        try:
            st=os.stat(f); dst=KEEP+"/"+os.path.basename(f)
            if time.time()-st.st_mtime<min_age: continue  # still being written
            if os.path.exists(dst) and os.path.getmtime(dst)>=st.st_mtime: continue
            shutil.copy2(f,dst+".tmp"); os.replace(dst+".tmp",dst); print("saved to Drive:",os.path.basename(f),flush=True)
        except OSError as e: print("Drive backup Error:",f,e,flush=True)
def backup_loop():
    while True: time.sleep(30); backup()
if KEEP and not os.path.exists(OUT+"/latest.pdparams") and os.path.exists(KEEP+"/latest.pdparams"):
    for f in glob.glob(KEEP+"/*"):
        if not f.endswith((".tmp",".zip")): shutil.copy2(f,OUT+"/"+os.path.basename(f))
    print("restored checkpoint from Drive",flush=True)
if not os.path.exists(W+"/.setup_ok"):
    sh("pip -q install paddlepaddle-gpu==3.3.1 -i https://www.paddlepaddle.org.cn/packages/stable/cu126/")
    if not os.path.exists(R): sh("git clone --depth 1 -b v3.7.0 https://github.com/PaddlePaddle/PaddleOCR "+R)
    sh("pip -q install -r requirements.txt onnx datasets uv", R)
    sh("apt-get -qq install -y fonts-dejavu fonts-liberation fonts-noto-core fonts-roboto fonts-open-sans > /dev/null")
    open(W+"/.setup_ok","w").close()
BASE=W+"/PP-OCRv6_small_rec_pretrained.pdparams"
if not os.path.exists(BASE):
    sh("wget -q -O "+BASE+".tmp https://paddle-model-ecology.bj.bcebos.com/paddlex/official_pretrained_model/PP-OCRv6_small_rec_pretrained.pdparams")
    os.rename(BASE+".tmp",BASE)

# 1. dictionary: keep the original order, append the missing Vietnamese letters
old=open(R+"/ppocr/utils/dict/ppocrv6_dict.txt",encoding="utf-8").read().split("\n")
if old and old[-1]=="": old.pop()
vi="àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
vi+=vi.upper()
add=[c for c in vi if c not in old]; new=old+add
open(W+"/dict_vi.txt","w",encoding="utf-8").write("\n".join(new)+"\n")
print("dict",len(old),"->",len(new),flush=True)

# 2. synthetic screen text
from PIL import Image, ImageDraw, ImageFont, ImageFilter
from datasets import load_dataset
random.seed(7)
NTR,NVA={"smoke":(2000,300),"quick":(40000,1000),"full":(240000,4000)}[MODE]
allowed=set(new)|{" "}
def chunks(lang,n):
    got=0
    for row in load_dataset("wikimedia/wikipedia","20231101."+lang,split="train",streaming=True):
        words=unicodedata.normalize("NFC",row["text"]).split(); i=0
        while i<len(words) and got<n:
            k=random.randint(1,7); s=" ".join(words[i:i+k]); i+=k
            while len(s)>25 and " " in s: s=s.rsplit(" ",1)[0]
            if not s or len(s)>25 or not set(s)<=allowed: continue
            if random.random()<0.03: s=s.upper()
            if not set(s)<=allowed: continue
            got+=1; yield s
        if got>=n: return
fonts=[f for f in glob.glob("/usr/share/fonts/**/*.ttf",recursive=True) if any(k in f for k in ("DejaVuSans","Liberation","NotoSans-","NotoSerif-","NotoSansMono-","Roboto-","OpenSans-"))]
def covers(f):
    ft=ImageFont.truetype(f,20); miss=bytes(ft.getmask("\uffff"))
    return all(bytes(ft.getmask(c))!=miss for c in "ạảộữỵđƯƠ")
fonts=[f for f in fonts if covers(f)]; print("fonts",len(fonts),flush=True)
def render(s,path):
    f=ImageFont.truetype(random.choice(fonts),random.randint(11,24))
    dark=random.random()<0.5
    bg=tuple(random.randint(8,55) if dark else random.randint(205,255) for _ in range(3))
    g=random.randint(170,245) if dark else random.randint(0,90); fg=(g,g,g)
    if random.random()<0.1: fg=(90,160,255) if dark else (20,80,200)
    b=f.getbbox(s); px,py=random.randint(1,8),random.randint(0,5)
    im=Image.new("RGB",(b[2]+2*px,int(f.size*1.35)+2*py),bg); ImageDraw.Draw(im).text((px,py),s,font=f,fill=fg)
    if random.random()<0.15: im=im.resize((max(8,int(im.width*0.8)),max(8,int(im.height*0.8))),Image.BILINEAR)
    if random.random()<0.1: im=im.filter(ImageFilter.GaussianBlur(0.5))
    im.save(path,quality=random.randint(70,97))
for name,n in (("train",NTR),("val",NVA)):
    lab=D+"/"+name+".txt"
    if os.path.exists(lab): continue
    items=list(chunks("vi",int(n*0.65)))+list(chunks("en",n-int(n*0.65))); random.shuffle(items)
    with open(lab+".tmp","w",encoding="utf-8") as out:
        for i,s in enumerate(items):
            p="img/%s_%06d.jpg"%(name,i); render(s,D+"/"+p); out.write(p+"\t"+s+"\n")
            if i%20000==0: print(name,i,flush=True)
    os.rename(lab+".tmp",lab)

# 3. config
import yaml
C=yaml.safe_load(open(R+"/configs/rec/PP-OCRv6/PP-OCRv6_small_rec.yml",encoding="utf-8"))
G=C["Global"]
G.update(character_dict_path=W+"/dict_vi.txt",pretrained_model=W+"/init",save_model_dir=OUT,use_space_char=True,
         epoch_num={"smoke":1,"quick":3,"full":8}[MODE],save_epoch_step=1,eval_batch_step=[0,{"smoke":20,"quick":400,"full":2000}[MODE]],print_batch_step=10 if A.smoke else 100,distributed=False)
C["Optimizer"]["lr"].update(learning_rate=0.0001,warmup_epoch=1 if MODE=="full" else 0)
for k,n in (("Train","train"),("Eval","val")):
    C[k]["dataset"].update(data_dir=D,label_file_list=[D+"/"+n+".txt"]); C[k]["loader"]["num_workers"]=2
if "sampler" in C["Train"]: C["Train"]["sampler"]["first_bs"]=96
C["Train"]["loader"]["batch_size_per_card"]=96
cfg=W+"/cfg"+SUF+".yml"; yaml.safe_dump(C,open(cfg,"w",encoding="utf-8"),allow_unicode=True)

# 4. widen the vocabulary layers and keep every old class weight
sys.path.insert(0,R); os.chdir(R)
import numpy as np, paddle
from ppocr.modeling.architectures import build_model
from ppocr.postprocess import build_post_process
post=build_post_process(C["PostProcess"],G); n=len(post.character)
C["Architecture"]["Head"]["out_channels_list"]={"CTCLabelDecode":n,"NRTRLabelDecode":n+3}
model=build_model(C["Architecture"]); want=model.state_dict(); have=paddle.load(BASE)
have=have.get("state_dict",have)
def labels(chars,size):
    ctc=["blank"]+chars+[" "]; nr=["blank","<unk>","<s>","</s>"]+chars+[" "]
    for L in (ctc,nr,nr+["<pad>"]):
        if len(L)==size: return L
    return None
def base_of(c): return unicodedata.normalize("NFD",c)[0].replace("đ","d").replace("Đ","D")
state={}; missing=[]
for k,v in want.items():
    if k not in have: missing.append(k); continue
    o=np.array(have[k]); t=np.array(v)
    if o.shape==t.shape: state[k]=paddle.to_tensor(o); continue
    axes=[i for i in range(t.ndim) if o.shape[i]!=t.shape[i]]
    assert len(axes)==1,(k,o.shape,t.shape)
    ax=axes[0]; lo,ln=labels(old,o.shape[ax]),labels(new,t.shape[ax])
    assert lo and ln,("unknown vocabulary layout",k,o.shape,t.shape,len(old),len(new))
    om=np.moveaxis(o,ax,0); tm=np.moveaxis(t.copy(),ax,0); idx={c:i for i,c in enumerate(lo)}
    for j,c in enumerate(ln):
        src=c if c in idx else base_of(c) if len(c)==1 else None
        if src in idx: tm[j]=om[idx[src]]
    state[k]=paddle.to_tensor(np.moveaxis(tm,0,ax)); print("widened",k,o.shape,"->",t.shape)
print("params",len(want),"loaded",len(state),"missing",len(missing),missing[:5],flush=True)
assert len(missing)<len(want)*0.05,"checkpoint keys do not match the model"
paddle.save(state,W+"/init.pdparams"); del model
paddle.device.cuda.empty_cache()

# 5. train, export, convert, package
resume=" -o Global.checkpoints="+OUT+"/latest" if os.path.exists(OUT+"/latest.pdparams") else ""
threading.Thread(target=backup_loop,daemon=True).start()
try: sh("python tools/train.py -c "+cfg+resume, R)
finally: backup(0)
best=OUT+"/best_accuracy"
if not os.path.exists(best+".pdparams"): best=OUT+"/latest"
# export/convert in a py3.12 venv: paddle2onnx has no py3.13 wheel and rejects fine-tuned models exported by paddle 3.3
sh("test -x /content/exp312/bin/paddle2onnx || (uv venv -q --python 3.12 /content/exp312 && uv pip install -q --python /content/exp312/bin/python setuptools paddlepaddle==3.2.1 paddle2onnx==2.1.0 -r requirements.txt)", R)
sh("/content/exp312/bin/python tools/export_model.py -c %s -o Global.pretrained_model=%s Global.save_inference_dir=%s/inference"%(cfg,best,OUT), R)
sh("/content/exp312/bin/paddle2onnx --model_dir %s/inference --model_filename inference.json --params_filename inference.pdiparams --save_file %s/rec_vi.onnx"%(OUT,OUT))
import onnx
m=onnx.load(OUT+"/rec_vi.onnx"); meta=m.metadata_props.add(); meta.key="character"; meta.value="\n".join(new); onnx.save(m,OUT+"/rec_vi.onnx")
with zipfile.ZipFile(W+"/result"+SUF+".zip","w") as z:
    z.write(OUT+"/rec_vi.onnx","rec_vi.onnx"); z.write(W+"/dict_vi.txt","dict_vi.txt")
    for f in (OUT+"/train.log",best+".pdparams"):
        if os.path.exists(f): z.write(f,os.path.basename(f))
if KEEP: shutil.copy2(W+"/result"+SUF+".zip",KEEP+"/result.zip"); print("result.zip copied to Drive",flush=True)
print("DONE",flush=True)
