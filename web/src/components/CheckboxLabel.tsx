import type {InputHTMLAttributes,ReactNode} from "react";
import "./CheckboxLabel.css";

type CheckboxLabelProps=Omit<InputHTMLAttributes<HTMLInputElement>,"type"|"children"|"className">&{children:ReactNode;className?:string};

export function CheckboxLabel({children,className="",...inputProps}:CheckboxLabelProps){
  return <label className={`checkbox-choice ${className}`.trim()}><input type="checkbox" {...inputProps}/><span className="checkbox-choice__text">{children}</span></label>;
}
