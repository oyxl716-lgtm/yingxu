import React from 'react';
import {Info} from 'lucide-react';

export default function InfoTip({text,place='bottom'}){
  if(!text)return null;
  return <span className={`info-tip is-${place}`} tabIndex={0} aria-label={text}>
    <Info size={14}/>
    <span className="info-tip-bubble" role="tooltip">{text}</span>
  </span>;
}
