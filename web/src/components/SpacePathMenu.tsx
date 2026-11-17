import {useEffect,useRef,useState,type MouseEvent} from "react";
import {createPortal} from "react-dom";

async function copyPath(path:string){
  if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(path);return;}
  const previous=document.activeElement;
  const field=document.createElement("textarea");field.value=path;field.readOnly=true;
  field.style.cssText="position:fixed;left:-10000px;top:0";document.body.append(field);
  try{field.select();if(!document.execCommand("copy"))throw new Error("clipboard unavailable");}
  finally{field.remove();if(previous instanceof HTMLElement)previous.focus();}
}

export function useSpacePathMenu(){
  const [menu,setMenu]=useState<{path:string;x:number;y:number}>();
  const [message,setMessage]=useState("");const element=useRef<HTMLDivElement>(null);
  const previousFocus=useRef<HTMLElement|null>(null);
  useEffect(()=>{
    if(!menu)return;
    element.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const dismiss=(event:Event)=>{if(!element.current?.contains(event.target as Node))setMenu(undefined);};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape"){event.preventDefault();setMenu(undefined);previousFocus.current?.focus();}};
    const close=()=>setMenu(undefined);
    document.addEventListener("pointerdown",dismiss);document.addEventListener("keydown",escape);
    window.addEventListener("scroll",close,true);window.addEventListener("resize",close);window.addEventListener("blur",close);
    return()=>{document.removeEventListener("pointerdown",dismiss);document.removeEventListener("keydown",escape);window.removeEventListener("scroll",close,true);window.removeEventListener("resize",close);window.removeEventListener("blur",close);};
  },[menu]);
  useEffect(()=>{if(!message)return;const timer=setTimeout(()=>setMessage(""),3500);return()=>clearTimeout(timer);},[message]);
  function open(event:MouseEvent,path:string){
    event.preventDefault();event.stopPropagation();previousFocus.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const bounds=event.currentTarget.getBoundingClientRect();
    const x=event.clientX||bounds.left,y=event.clientY||bounds.bottom;
    setMessage("");setMenu({path,x:Math.max(8,Math.min(x,window.innerWidth-296)),y:Math.max(8,Math.min(y,window.innerHeight-105))});
  }
  const content=<>{menu&&createPortal(<div ref={element} className="disk-explorer__path-menu" role="menu" aria-label="目录操作" style={{left:menu.x,top:menu.y}} onContextMenu={e=>e.preventDefault()}>
    <button type="button" role="menuitem" onClick={()=>{
      const path=menu.path;setMenu(undefined);
      void copyPath(path).then(()=>setMessage("已复制绝对路径："+path)).catch(()=>setMessage("复制失败，请重试或手动复制路径："+path));
      previousFocus.current?.focus();
    }}>复制绝对路径</button><code title={menu.path}>{menu.path}</code>
  </div>,document.body)}{message&&<p className="disk-explorer__copy-status" role="status">{message}</p>}</>;
  return {open,content};
}
