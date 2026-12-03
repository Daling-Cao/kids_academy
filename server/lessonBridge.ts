// Script injected into interactive lesson pages (see the /widget-files route).



// Injected into the HTML of interactive lesson versions. The page runs in a
// sandbox without access to the app, so it talks to the classroom through
// postMessage only. Pages can call window.KidsAcademy.* to report quiz
// progress and reading position; selecting text always offers "ask the teacher".
export const LESSON_BRIDGE = `<script>(function(){
if(window.KidsAcademy)return;
function send(m){m.source='kidsacademy';try{window.top.postMessage(m,'*');}catch(e){}}
var cbs=[],loadCbs=[],checkCbs={},checkSeq=0;
window.addEventListener('message',function(e){var m=e.data;if(e.source!==window.parent||!m||m.source!=='kidsacademy-host')return;
if(m.type==='checkResult'){var f=checkCbs[m.reqId];delete checkCbs[m.reqId];if(f){try{f(m.result||null);}catch(x){}}return;}
if(m.type==='lessonState'){var o=null;try{o=m.state?JSON.parse(m.state):null;}catch(x){o=null;}var l=loadCbs;loadCbs=[];l.forEach(function(f){try{f(o);}catch(x){}});return;}
if(m.type!=='state')return;window.KidsAcademy.completed=!!m.completed;cbs.forEach(function(f){try{f(!!m.completed);}catch(x){}});});
window.KidsAcademy={
  // Declare that the page has a quiz, so finishing it can be rewarded.
  hasQuiz:function(){send({type:'hasQuiz'});},
  // Report one answered question (correct: boolean, id: any stable question id).
  answer:function(correct,id){send({type:"answer",correct:!!correct,id:String(id==null?"":id)});},
  // Report where the learner is; atEnd=true on the last page of a lesson without a quiz.
  progress:function(atEnd){send({type:'progress',atEnd:!!atEnd});},
  // Let the server grade one pick against the lesson's answers.json (the page has no answer key):
  // fn({correct, why, wrongAttempts}) or fn(null) when it cannot be graded. Report no answer() for it.
  check:function(id,option,fn){var r=++checkSeq;checkCbs[r]=fn||function(){};send({type:'check',reqId:r,id:String(id==null?'':id),option:option});},
  // Report that the quiz is finished.
  finished:function(){send({type:"finished"});},
  // Called with true once the learner has completed this lesson (also after a reload), so the page can unlock its navigation.
  onCompleted:function(fn){cbs.push(fn);if(window.KidsAcademy.completed)fn(true);},
  completed:false,
  // Remember where the learner is (any JSON-able object), per student and lesson.
  saveState:function(o){var t;try{t=JSON.stringify(o);}catch(x){return;}if(t&&t.length<=20000)send({type:'saveState',state:t});},
  // Get the remembered object back: fn(obj) or fn(null). Called once.
  loadState:function(fn){loadCbs.push(fn);send({type:'loadState'});},
  ask:function(text){send({type:'ask',text:String(text||'').slice(0,600)});}
};
var btn=null,timer=null;
function hide(){if(btn){btn.remove();btn=null;}}
function show(){
  var sel=window.getSelection();var text=sel?sel.toString().trim():'';
  if(!text||!sel.rangeCount){hide();return;}
  var r=sel.getRangeAt(0).getBoundingClientRect();
  if(!btn){
    btn=document.createElement('button');btn.type='button';btn.textContent='\\u2753 Lehrer fragen';
    btn.setAttribute('style','position:fixed;z-index:2147483647;background:#f97316;color:#fff;border:0;border-radius:999px;padding:6px 12px;font:700 13px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);cursor:pointer;white-space:nowrap');
    btn.addEventListener('mousedown',function(e){e.preventDefault();});
    btn.addEventListener('click',function(){var t=window.getSelection().toString().trim();hide();if(t)window.KidsAcademy.ask(t);});
    document.documentElement.appendChild(btn);
  }
  btn.style.left=Math.min(Math.max(4,r.right+6),window.innerWidth-140)+'px';
  btn.style.top=Math.min(Math.max(4,r.top-4),window.innerHeight-40)+'px';
}
function schedule(){clearTimeout(timer);timer=setTimeout(show,250);}
document.addEventListener('mouseup',schedule);
document.addEventListener('touchend',schedule);
document.addEventListener('keyup',function(e){if(e.shiftKey)schedule();});
document.addEventListener('selectionchange',function(){var s=window.getSelection();if(!s||!s.toString().trim())hide();});
})();</script>`;
