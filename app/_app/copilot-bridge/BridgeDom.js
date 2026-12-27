const all=(s,root=document)=>Array.from(root.querySelectorAll(s));
const visible=n=>!!n.getClientRects().length && getComputedStyle(n).visibility!=='hidden';
const label=n=>(n.getAttribute('aria-label')||n.title||n.innerText||'').trim();
const buttons=all('button,[role=button],a').filter(visible);
const editor=all('#m365-chat-editor-target-element,[data-lexical-editor=true],[role=textbox][contenteditable=true]').find(n=>visible(n)&&n.isContentEditable);
const userSel='[data-content="user-message"],[data-message-author-role="user"],[data-testid*="user-message" i],[data-testid*="usermessage" i],[data-testid*="user-query" i],[data-testid*="user-turn" i],[class*="ChatMyMessage"]:not([class*="ChatMyMessage__"]),[class*="fai-MyMessage"]:not([class*="MyMessage__"]),[data-testid="chatQuestion"],[data-testid*="chat-question" i],[class*="fai-UserMessage"]:not([class*="UserMessage__"])';
const answerSel='[data-testid="markdown-reply"],[data-content="ai-message"],[class*="ai-message" i],[role="article"][data-author="assistant"],[role="article"][aria-label*="Copilot" i],[data-message-author-role="assistant"]';
const panelSel='[id*="cot-" i],[aria-label*="推論"],[aria-label*="思考"],[aria-label*="ツール実行"],[data-testid*="reasoning" i],[data-testid*="thinking" i],[data-testid*="tool-output" i],[data-testid*="code-execution" i]';
const bubble=userSel+','+answerSel+','+panelSel+',[contenteditable=true]';
const chipSel='.fx-Attachment,.fai-BebopAttachment,[data-testid="attachment-chip"],[data-testid*="attachment-item" i],.fai-ChatInputEntity';
const busySel='[aria-busy=true],[role=progressbar],[data-streaming=true],[data-testid="streaming"]';
const dialogSel='dialog,[role=dialog],[role=alertdialog]';
const composer=editor&&editor.closest('.fai-ChatInput,[class*="Composer" i],form,[role=form],[data-testid*="chat-input" i]')||findComposer();

function safeComposerScope(scope) {
    const forbidden='nav,aside,[role=navigation],'+dialogSel+','+userSel+','+answerSel;
    const editable='[contenteditable]:not([contenteditable=false i])';
    return !scope.matches('body,html,main,[role=main],'+forbidden+','+editable)&&
        !scope.querySelector(forbidden)&&!all(editable,scope).some(n=>n!==editor)&&
        all('.fx-AttachmentList',scope).filter(n=>!editor.contains(n)).length<=1;
}

function findComposer() {
    if(!editor)return;
    let scope=editor.parentElement,candidate,limit=12;
    for(let depth=1;scope&&depth<=limit;depth++,scope=scope.parentElement){
        if(!safeComposerScope(scope))break;
        const triggers=attachmentTriggers(scope).length;
        if(candidate&&triggers>=2)break;
        if(all('.fx-AttachmentList,'+chipSel,scope).some(n=>!editor.contains(n)))return scope;
        if(candidate)continue;
        if(triggers===1||
           buttons.some(b=>scope.contains(b)&&b.matches('button,[role=button]')&&!b.closest(chipSel)&&
               (b.matches('.fai-SendButton,button[data-testid*="send" i],button[type=submit]')||
                /^(送信|メッセージを送信|送信する|send|send message|submit)$/i.test(label(b))))){
            candidate=scope;
            limit=depth+3;
        }
    }
    return candidate||editor.parentElement;
}

const fresh=()=>!!editor&&!editor.innerText.trim()&&!document.querySelector(userSel+','+answerSel)&&!composer.querySelector(chipSel);
const modelMenuSel='[role=menu],[role=listbox],.fui-MenuPopover,.fui-Listbox';
const modelItemSel='[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option]';
const outsideModelSel=bubble+',nav,aside,[role=navigation],[role=complementary],[aria-label*="sidebar" i],[aria-label*="サイドバー"],[aria-hidden=true],[inert]';
const disabledModelSel='[disabled],[aria-disabled=true],[data-disabled=true]';
const modelPopupSel=modelMenuSel+','+modelItemSel;
const modelNameRx=/モデル|\bmodel\b/i;
const nonModelSel=outsideModelSel+','+chipSel+','+dialogSel+
    ',.fx-AttachmentList,.fx-AttachmentOverflowMenuButton,[data-composer-chip],[role=alert],[role=status],[role=tab],[role=tablist],[class*="GroundingCommandBar"]';
const pickerSuffix=/(?:[,、:：–—-]\s*|\s+)(?:AI\s*|Copilot\s*)?(?:モデル\s*(?:セレクター|スイッチャー|ピッカー|選択|メニュー)|models?\s*(?:selector|switcher|picker|menu))$/i;
const modelLabelRx = /^(?:(?:select|choose|change|switch|current|ai|copilot)\s+)?models?(?:\s*(?:selector|switcher|picker|menu|options?)|(?:\s*[:：–—-]\s*|\s*\().*)?$|^(?:AI\s*|Copilot\s*|使用(?:中)?の?)?モデル(?:を?(?:選択|切替|切り替える|変更)(?:する)?|の?(?:選択|切替|変更|メニュー)|(?:\s*[:：–—-]\s*|\s*[（(]).*)?$/i;
const modelFamilyRx=/^(?:(?:GPT|Claude|Opus|Sonnet|Think Deeper|Quick(?:\s+response)?)\b|クイック応答)/i;
const pickerLabel=value=>modelLabelRx.test(value)||/^モデル\s*(セレクター|スイッチャー|ピッカー)$/i.test(value)||
    (pickerSuffix.test(value)&&value.replace(pickerSuffix,'').length<=40);
const modelValueRx=/^(Auto|自動)(?:$|\s*[(（,:：、–—-]|\s+(?:model\b|モデル|recommended\b|推奨))/i;
const autoNameRx=/^(Auto|自動)(\s|$)/i;
const skipModelRx=/削除|取り消し|remove|delete|dismiss|エージェント|agent|その他のオプション|more options|フィードバック|feedback|ヘルプ|help|ダウンロード|download|プレビュー|preview|コネクタ|connectors?|プロンプト|prompts?|添付|attach|ファイル|file|upload|アップロード|plugin|プラグイン|新しいチャット|new chat|履歴|history|サイドバー|sidebar|ナビゲーション|navigation|アカウント|account|プロフィール|profile|設定|settings|共有|share|auto[- ]?(fill|save|translate|correct|play)|自動(入力|保存|翻訳|再生|修正)/i;

function modelText(node) {
    // A combobox can contain its own options. Only read the rendered trigger text.
    if(!node.querySelector(modelPopupSel))return node.innerText.trim();
    const parts=[];
    const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
    while(walker.nextNode()){
        const parent=walker.currentNode.parentElement;
        if(visible(parent)&&!parent.closest(modelPopupSel+', [aria-hidden=true]'))parts.push(walker.currentNode.data);
    }
    return parts.join(' ').trim();
}

function modelCandidateRecords() {
    const eligible=n=>n instanceof HTMLElement&&visible(n)&&!n.closest(nonModelSel+','+modelPopupSel);
    const fixed=all('#gptModeSwitcher,[data-testid="model-switcher"]').filter(eligible);
    if(fixed.length)return fixed.map(node=>({node,src:node.id==='gptModeSwitcher'?'id':'tid'}));
    const named=[],shown=[];
    for(const n of all(':is(button:not([role]),[role=button])[aria-haspopup],[role=combobox]')){
        if(!eligible(n))continue;
        if(!n.matches('[role=combobox]')&&!['menu','listbox','true'].includes(n.getAttribute('aria-haspopup')))continue;
        const aria=(n.getAttribute('aria-label')||'').trim();
        const text=modelText(n).replace(/\s+/g,' ');
        if(skipModelRx.test(aria+' '+text+' '+n.title))continue;
        if(pickerLabel(aria))named.push({node:n,src:'named'});
        else if([text,aria].some(value=>value.length<=40&&(pickerLabel(value)||modelFamilyRx.test(value)||modelValueRx.test(value)))){
            if(aria&&!modelValueRx.test(aria)&&!modelFamilyRx.test(aria))continue;
            shown.push({node:n,src:'shown'});
        }
    }
    return named.length?named:shown;
}

function nearestModels(candidates) {
    if(candidates.length<2)return candidates;
    for(let scope=composer;scope;scope=scope.parentElement){
        const local=candidates.filter(n=>scope.contains(n));
        if(local.length)return local;
    }
    return candidates;
}

const rawModelRecords=modelCandidateRecords();
const modelCandidates=()=>rawModelRecords.map(r=>r.node);
const models=nearestModels(modelCandidates());
const model=models.length===1?models[0]:null;
function modelLabels(node) {
    const children=all('[aria-label],[title]',node).filter(n=>!n.closest(modelPopupSel+',[aria-hidden=true]'));
    return [node,...children].flatMap(n=>[n.getAttribute('aria-label'),n.getAttribute('title')]).filter(Boolean);
}

function extractPickerModel(raw) {
    const name=raw.replace(/\s+/g,' ').trim().replace(pickerSuffix,'').replace(/^(?:model|モデル)\s*[:：]\s*/i,'').trim();
    return pickerLabel(name)?'':name;
}

function stampSelectedIfLabelOnly(node,name) {
    const text=modelText(node).replace(/\s+/g,' ');
    delete node.dataset.copilotBridgeModel;
    if(!text||pickerLabel(text)){
        node.dataset.copilotBridgeModel=name;
        node.dataset.copilotBridgeModelText=text;
    }
}

function auto() {
    if(!model)return false;
    const text=modelText(model),name=modelLabels(model).join(' ')+' '+text;
    if(/\bAuto\b|自動/i.test(name)&&!skipModelRx.test(name))return true;
    return model.dataset.copilotBridgeModel==='Auto'&&text===model.dataset.copilotBridgeModelText&&
        (!text||modelLabelRx.test(text));
}

function modelMenus() {
    const expanded=model.getAttribute('aria-expanded');
    if(expanded==='false')return [];
    const controls=model.getAttribute('aria-controls');
    if(!controls&&expanded!=='true')return [];
    const roots=all(modelMenuSel).filter(n=>visible(n)&&!n.closest(outsideModelSel+','+modelItemSel));
    // Fluent popovers can wrap a single semantic menu.
    const menus=roots.filter(n=>!roots.some(other=>other!==n&&n.contains(other)));
    if(controls){
        const owners=roots.filter(n=>n.id===controls);
        return owners.length===1?menus.filter(n=>owners[0].contains(n)):[];
    }
    const otherTriggers=all('[aria-controls]').filter(n=>n!==model);
    return menus.filter(n=>{
        if(n.id&&otherTriggers.some(trigger=>trigger.getAttribute('aria-controls').split(/\s+/).includes(n.id)))return false;
        const labelledBy=n.getAttribute('aria-labelledby');
        if(labelledBy)return !!model.id&&labelledBy.split(/\s+/).includes(model.id);
        return model.contains(n)||modelNameRx.test(n.getAttribute('aria-label'))||
            all(modelItemSel,n).some(item=>visible(item)&&modelFamilyRx.test(modelItemName(item)));
    });
}

function modelItemName(item) {
    const primary=item.querySelector('.fai-CapabilityPickerMenuItem__primaryContentWrapper,.fui-MenuItem__content > span:first-child');
    const text=primary&&visible(primary)?primary.innerText.trim():item.innerText.trim().split('\n')[0]||item.getAttribute('aria-label')?.trim()||'';
    return modelLimit(text)?text.replace(/^((?:Claude )?Sonnet(?: \d+(?:\.\d+)*)?)[\s:：,、-]+.+$/i,'$1'):text;
}

const noSwitcher=()=>!models.length&&!!editor;

function clearImplicitModel() {
    for(const n of all('[data-copilot-bridge-implicit]'))delete n.dataset.copilotBridgeImplicit;
}

function acceptImplicitModel(node) {
    if(node.getAttribute('aria-expanded')==='true')node.click();
    node.dataset.copilotBridgeImplicit='true';
    return 'ready';
}

function selectedModel(name,implicit=false) {
    if(!name||name==='Auto')return auto()||noSwitcher()||!!(implicit&&model?.dataset.copilotBridgeImplicit==='true');
    if(!model)return false;
    const text=modelText(model).replace(/\s+/g,' ');
    const actual=extractPickerModel(text)||modelLabels(model).map(extractPickerModel).find(Boolean);
    if(actual)return actual===name||(/^(Opus|Sonnet)\s/.test(name)&&actual==='Claude '+name);
    return model.dataset.copilotBridgeModel===name&&text===(model.dataset.copilotBridgeModelText||'');
}

function retryModelMenu(poll,elapsedMs,previousMs) {
    return poll%30===0||Math.floor(elapsedMs/1500)>Math.floor(previousMs/1500);
}

function selectModel(name,scan,poll,elapsedMs=0,force=false,previousMs=0,implicit=false,agent=false,attachCount=0) {
    const result={state:'waiting',names:[]};
    if(!scan&&name==='Auto'){
        result.state=ensureAuto(poll,elapsedMs,previousMs,implicit,agent||attachCount>0,result);
        if(result.state==='waiting'&&!result.step&&model){
            const menus=modelMenus();
            if(menus.length===1){
                const groups=modelEntries(menus[0]).filter(isModelGroup);
                const priority=n=>Number(n.dataset.testid==='gptSubMenuModelTrigger-AutoGroup');
                if(groups.length)return visitModelGroups(groups.sort((a,b)=>priority(b)-priority(a)),[],name,false,result,force,implicit);
            }
        }
        return result;
    }
    if(scan&&!force&&name==='Auto'&&(poll>=60||elapsedMs>=3000)&&selectedModel('Auto')){
        if(model&&model.getAttribute('aria-expanded')==='true')model.click();
        return {state:'ready',names:['Auto'],skip:true};
    }
    if(!model||model.closest(disabledModelSel)){
        if(force||name!=='Auto'){
            if(noSwitcher()&&(poll>=60||elapsedMs>=3000))return {state:'unavailable',names:[],reason:'model_not_in_menu'};
            if(model&&(poll>=30||elapsedMs>=1500))return {state:'unavailable',names:[],reason:'model_disabled'};
        }
        return result;
    }
    const menus=modelMenus();
    if(!menus.length){
        if(!scan&&selectedModel(name))result.state='ready';
        else if((poll>0||model.getAttribute('aria-expanded')!=='true')&&retryModelMenu(poll,elapsedMs,previousMs))model.click();
        return result;
    }
    if(menus.length!==1)return result;
    const items=modelEntries(menus[0]);
    if(!items.length||scan&&!(poll>=30||elapsedMs>=1500))return result;
    const groups=items.filter(isModelGroup);
    const leaves=items.filter(n=>!isModelGroup(n));
    if(!scan&&chooseModel(leaves,name,result))return result;
    if(groups.length||!scan)return visitModelGroups(groups,leaves,name,scan,result,force,implicit);
    return finishModelScan(result,leaves.map(modelValue).filter(Boolean),leaves,name,force,implicit);
}

function finishModelScan(result,names,leaves,name,force,implicit) {
    result.names=[...new Set(names)];
    if(selectedModel(name,implicit)){
        if(model.getAttribute('aria-expanded')==='true')model.click();
        result.state='ready';
    }else if(!chooseModel(leaves,name,result,true)){
        if(model.getAttribute('aria-expanded')==='true')model.click();
        if(name==='Auto'&&implicit)result.state=acceptImplicitModel(model);
        else if(force&&result.names.length&&!result.names.includes(name))result.state='ready';
        else {result.state='unavailable';result.reason='model_not_in_menu';}
    }
    return result;
}

const isModelGroup=n=>n.matches('[aria-haspopup]:not([aria-haspopup=false])')||
    /^(?:その他(?:のモデル)?|More(?:\s+models)?)[.…]*$/i.test(modelItemName(n));
const modelValue=n=>autoNameRx.test(modelItemName(n))?'Auto':modelItemName(n);
const modelEntries=menu=>all(modelItemSel,menu).filter(n=>visible(n)&&!n.closest(outsideModelSel)&&n.closest(modelMenuSel)===menu);

function chooseModel(items,name,result,confirmNow=false) {
    const choices=items.filter(n=>modelValue(n)===name&&(name!=='Auto'||!skipModelRx.test(modelItemName(n))));
    if(choices.length!==1)return false;
    const item=choices[0];
    const reason=[item.innerText,item.title,item.getAttribute('aria-label'),item.getAttribute('aria-description'),
        ...(item.getAttribute('aria-describedby')||'').split(/\s+/).filter(Boolean).map(id=>document.getElementById(id)?.textContent)].join(' ');
    if(modelLimit(reason)){result.state='limited';result.limitScope=limitScope(reason);}
    else if(item.closest(disabledModelSel)){
        result.state='unavailable';
        result.reason='model_disabled';
    }
    else {
        stampSelectedIfLabelOnly(model,name);
        item.click();
        if(confirmNow&&selectedModel(name))result.state='ready';
    }
    if(result.state!=='waiting'&&model?.getAttribute('aria-expanded')==='true')model.click();
    return true;
}

async function openModelGroup(group,deadline) {
    const before=new Set(all(modelMenuSel).filter(visible));
    if(group.getAttribute('aria-expanded')!=='true')group.click();
    for(let i=0;i<30&&performance.now()<deadline;i++){
        if(i===3&&group.getAttribute('aria-expanded')!=='true'){
            group.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
            group.dispatchEvent(new MouseEvent('mouseenter'));
        }
        const id=group.getAttribute('aria-controls');
        const menus=all(modelMenuSel).filter(n=>{
            if(!visible(n)||n.closest(outsideModelSel)||n.contains(group))return false;
            if(id)return document.getElementById(id)?.contains(n);
            const owner=n.getAttribute('aria-labelledby');
            if(owner)return !!group.id&&owner.split(/\s+/).includes(group.id);
            return group.contains(n)||!before.has(n);
        });
        const children=menus.filter(n=>!menus.some(other=>other!==n&&n.contains(other)));
        if(children.length===1){
            const items=modelEntries(children[0]);
            if(items.length)return items;
        }
        await new Promise(resolve=>setTimeout(resolve,50));
    }
    return [];
}

async function visitModelGroups(groups,leaves,name,scan,result,force,implicit) {
    const matchedGroups=[];
    const names=leaves.map(modelValue).filter(Boolean);
    const deadline=performance.now()+6000;
    const pending=groups.reverse();
    let incomplete=false;
    const visited=new Set();
    while(pending.length&&performance.now()<deadline){
        const group=pending.pop();
        if(visited.has(group)||group.closest(disabledModelSel)||!visible(group))continue;
        visited.add(group);
        const items=await openModelGroup(group,deadline);
        if(!items.length)incomplete=true;
        const options=items.filter(n=>!isModelGroup(n));
        if(scan){
            names.push(...options.map(modelValue).filter(Boolean));
            const matches=options.filter(n=>modelValue(n)===name);
            if(matches.length===1)matchedGroups.push({group,item:matches[0]});
        }else if(name==='Auto'){
            const choices=options.filter(n=>modelValue(n)==='Auto'&&!skipModelRx.test(modelItemName(n))&&!n.closest(disabledModelSel));
            if(choices.length===1){
                model.dataset.bridgeAutoAttempts=Number(model.dataset.bridgeAutoAttempts||0)+1;
                chooseModel(choices,name,result,true);
                if(result.state==='waiting')result.state='selecting';
                result.step='selecting';
                return result;
            }
        }else if(chooseModel(options,name,result))return result;
        pending.push(...items.filter(isModelGroup).reverse());
    }
    if(incomplete||pending.length){
        if(selectedModel(name))result.state='ready';
        model.click();
        result.reason='menu_incomplete_timeout';
    }else if(scan){
        // Fluent unmounts the previous submenu when a sibling opens.
        if(!selectedModel(name,implicit)&&!leaves.some(n=>modelValue(n)===name)&&matchedGroups.length===1){
            const {group,item}=matchedGroups[0];
            leaves=item.isConnected&&visible(item)?[item]:(await openModelGroup(group,deadline)).filter(n=>!isModelGroup(n));
            if(!leaves.length){
                model.click();
                result.reason='menu_incomplete_timeout';
                return result;
            }
        }
        return finishModelScan(result,names,leaves,name,force,implicit);
    }else if(name==='Auto'){
        result.step='no_auto';
        if(implicit)result.state=acceptImplicitModel(model);
        else if(model.getAttribute('aria-expanded')==='true')model.click();
    }
    else{
        model.click();
        result.state='unavailable';
        result.reason='model_not_in_menu';
    }
    return result;
}

function uploadInput(final,extension) {
    const rows=all('input[type=file]:enabled').filter(n=>!n.closest(dialogSel+',nav,aside')&&(n.id||n.accept));
    const score=n=>{
        const types=n.accept.toLowerCase().split(',').map(t=>t.trim());
        const matches=extension&&types.includes(extension);
        if(extension&&n.accept&&types.every(t=>t.startsWith('.'))&&!matches)return -1;
        return (n.id==='upload-file-button'?100:0)+(matches?30:0)+(n.accept?10:0)+(n.multiple?5:0)+(composer?.contains(n)?3:0);
    };
    const best=rows.sort((a,b)=>score(b)-score(a))[0];
    return best&&score(best)>0&&(best.id==='upload-file-button'||final)?best:null;
}

function ensureAuto(poll=0,elapsedMs=0,previousMs=0,implicit=false,restricted=false,result={}) {
    if(!model)return models.length?'ambiguous':(noSwitcher()&&(poll>=60||elapsedMs>=3000)?'ready':'missing');
    const counts=model.dataset;
    if(!poll){
        counts.bridgeOpenAttempts='0';
        counts.bridgeAutoAttempts='0';
    }
    if(selectedModel('Auto',implicit)){
        if(model.getAttribute('aria-expanded')==='true')model.click();
        return 'ready';
    }
    if(model.closest(disabledModelSel)){
        result.step='disabled';
        return implicit?acceptImplicitModel(model):'waiting';
    }
    const menus=modelMenus();
    if(Number(counts.bridgeAutoAttempts)>=2&&elapsedMs>=1500){
        result.step='selecting';
        if(implicit&&restricted)return acceptImplicitModel(model);
    }
    if(!menus.length){
        if(Number(counts.bridgeOpenAttempts)>=2&&elapsedMs>=2200&&!Number(counts.bridgeAutoAttempts)){
            result.step='no_menu';
            if(implicit&&restricted)return acceptImplicitModel(model);
            return 'waiting';
        }
        if((model.getAttribute('aria-expanded')==='true'||Number(counts.bridgeOpenAttempts)>0)&&
           !retryModelMenu(poll,elapsedMs,previousMs))return 'waiting';
        counts.bridgeOpenAttempts=Number(counts.bridgeOpenAttempts||0)+1;
        model.click();
        return 'opening';
    }
    if(menus.length!==1)return 'waiting';
    const menu=menus[0];
    const choices=all(modelItemSel,menu).filter(item=>{
        if(!(item instanceof HTMLElement)||!visible(item)||item.closest(disabledModelSel+','+outsideModelSel))return false;
        if(item.hasAttribute('aria-haspopup')||item.closest(modelMenuSel)!==menu||item.parentElement.closest(modelItemSel))return false;
        const name=modelItemName(item);
        return autoNameRx.test(name)&&!skipModelRx.test(name);
    });
    if(choices.length!==1){
        const items=modelEntries(menu);
        if(!choices.length&&elapsedMs>=400&&items.length&&!items.some(isModelGroup)){
            result.step='no_auto';
            if(implicit)return acceptImplicitModel(model);
        }
        return 'waiting';
    }
    stampSelectedIfLabelOnly(model,'Auto');
    counts.bridgeAutoAttempts=Number(counts.bridgeAutoAttempts||0)+1;
    choices[0].click();
    return 'selecting';
}

const uploadSel='[role=menuitem],[role=menuitemradio],[role=option]';
function attachmentTriggers(scope) {
    const candidates=buttons.filter(n=>scope&&scope.contains(n)&&n.matches('button,[role=button]')&&
        !n.closest(chipSel+','+dialogSel+',.fx-AttachmentList,.fx-AttachmentOverflowMenuButton')&&!/削除|remove|delete|dismiss|送信|send|停止|stop/i.test(label(n)));
    const fixed=candidates.filter(n=>/^PlusMenuButton(Loading)?$/i.test(n.dataset.testid));
    return fixed.length?fixed:candidates.filter(n=>/添付|attach|ファイルを追加|コンテンツを追加|add content|ソースの追加|add sources?|アップロード|upload/i.test(label(n)));
}

function composerReady() {
    return !!editor&&!!composer&&!editor.closest('[inert]')&&
        !attachmentTriggers(composer).some(b=>b.closest('[inert]')||/^PlusMenuButtonLoading$/i.test(b.dataset.testid));
}

function plusButton() {
    const matches=attachmentTriggers(composer);
    if(matches.length!==1)return {state:'missing'};
    const node=matches[0];
    const loading=node.closest('[disabled],[aria-disabled=true],[aria-busy=true],[data-disabled=true]')||
        /loading|読み?込み?中/i.test(node.dataset.testid+' '+label(node));
    return {node,state:loading?'loading':'ready'};
}

const popupSel='[role=menu],[role=listbox],.fui-MenuPopover,.fui-PopoverSurface,.fui-MenuList';
const visibleMark='data-copilot-bridge-visible';
const seenMark='data-copilot-bridge-seen';
const popupButtons=()=>all('button,[role=button]').filter(n=>n.parentElement?.closest(popupSel));

function uploadChoices() {
    const local=[],generic=[];
    const freshItem=n=>visible(n)&&!n.hasAttribute(visibleMark);
    const roles=all(uploadSel).filter(freshItem),plain=popupButtons().filter(freshItem);
    const counts={menuCount:all(popupSel).filter(freshItem).length,roleItems:roles.length,buttonItems:plain.length,
        cloudCount:0,dialogCount:0,disabledCount:0,submenuCount:0};
    for(const item of new Set([...roles,...plain])){
        const text=item.innerText||'';
        const names=[label(item),item.title||'',text,...text.split('\n')].map(s=>s.replace(/\s+/g,' ').trim().replace(/[….]+$/,'').trim());
        if(/OneDrive|SharePoint|クラウド|cloud|最近|recent|Teams|Loop|Outlook/i.test(names.join(' '))){counts.cloudCount++;continue;}
        const specific=names.some(s=>/デバイスからアップロード|コンピューターからアップロード|このデバイスから|ローカル ?ファイル|upload from (this |your |my )?(device|computer|pc)\b|from (this |your |my )?(device|computer|pc)\b|local files?\b/i.test(s));
        if(!specific&&!names.some(s=>/^(ファイルのアップロード|ファイルをアップロード|ファイルを追加|ファイルの追加|アップロード|upload|upload files?|upload a file|add files?)$/i.test(s)))continue;
        if(item.closest(dialogSel)){counts.dialogCount++;continue;}
        if(item.closest('[disabled],[aria-disabled=true],[data-disabled=true],[inert],[aria-hidden=true]')){counts.disabledCount++;continue;}
        if(item.hasAttribute('aria-haspopup')){counts.submenuCount++;continue;}
        (specific?local:generic).push(item);
    }
    const matches=local.length?local:generic;
    const choices=matches.filter(n=>!matches.some(other=>other!==n&&other.contains(n)));
    return {choices,counts:{...counts,localCount:local.length,genericCount:generic.length,candidateCount:choices.length}};
}

function uploadItem() {
    const {choices}=uploadChoices();
    return choices.length===1?choices[0]:null;
}

function plusPoint() {
    const {node,state}=plusButton();
    if(state!=='ready')return null;
    node.scrollIntoView({block:'center',inline:'center'});
    const r=node.getBoundingClientRect();
    if(!r.width||!r.height)return null;
    const x=r.left+r.width/2,y=r.top+r.height/2;
    return node.contains(document.elementFromPoint(x,y))?{x,y}:null;
}

function directInputs(extension) {
    return all('input[type=file]:enabled').filter(n=>{
        if(n.closest(dialogSel+',nav,aside,[inert]'))return false;
        if(!n.accept.trim())return n.id==='upload-file-button'||composer?.contains(n)||!n.hasAttribute(seenMark);
        const types=n.accept.toLowerCase().split(',').map(t=>t.trim());
        return types.includes('*/*')||!!extension&&types.includes(extension);
    });
}

function fallbackInput(extension) {
    const rows=directInputs(extension);
    for(const tier of [rows.filter(n=>!n.hasAttribute(seenMark)),rows.filter(n=>composer?.contains(n)),rows]){
        if(tier.length)return tier.length===1?tier[0]:null;
    }
    return null;
}

function pageKind(){
    const path=location.pathname;
    return path.endsWith('/home')?'home':path.includes('/chat/conversation/')?'conversation':path.includes('/chat')?'chat':'other';
}
function lexicalState(){
    if(!editor)return 'none';
    const v=editor.getAttribute('data-lexical-editor');
    if(v==='true')return 'ready';
    return v!==null||editor.id==='m365-chat-editor-target-element'?'pending':'none';
}
function hasLimitBanner(banners=visibleBanners()){
    const active=banners.filter(n=>n.dataset.copilotBridgeStale!==n.innerText&&modelLimit(n.innerText));
    return active.length?limitScope(active.map(n=>n.innerText).join(' ')):false;
}

async function recoverModel(data){
    if(data.selected&&data.selected!=='Auto'&&hasLimitBanner()){
        return {state:'model',modelError:'limited',limitScope:hasLimitBanner(),...inputDiag(data.selected,false,'limited')};
    }
    const r=await selectModel(data.selected||'Auto',false,data.modelPoll,data.modelElapsedMs,false,
        data.modelPrevMs,data.implicit,data.agent,data.attachCount);
    const step=r.step||(r.state==='ready'?'waiting':r.state);
    return {state:'model',modelError:r.state,limitScope:r.limitScope,modelReason:r.reason,...inputDiag(data.selected,data.implicit,step)};
}

function modelKind(value){
    const text=(value||'').trim();
    if(!text)return 'empty';
    if(modelValueRx.test(text))return 'auto';
    if(/^(quick|クイック応答)/i.test(text))return 'fast';
    for(const kind of ['gpt','claude','opus','sonnet','think','fast']){
        if(text.toLowerCase().startsWith(kind))return kind;
    }
    if(pickerLabel(text))return 'picker';
    return 'other'+Math.min(99,text.length);
}

function modelSummary(node){
    const src=rawModelRecords.find(r=>r.node===node).src;
    const tag=new Map([['BUTTON','btn'],['DIV','div'],['SPAN','span'],['INPUT','input'],['A','a']]).get(node.tagName)||'el';
    const role=node.getAttribute('role'),popup=node.getAttribute('aria-haspopup');
    const kind=!role?'none':role==='button'?'btn':role==='combobox'?'cb':role.startsWith('menuitem')?'mi':role==='tab'?'tab':'other';
    const menu=!popup?'none':popup==='listbox'?'list':['menu','true'].includes(popup)?popup:'other';
    const flags=(composer?.contains(node)?'c':'o')+(node.getAttribute('aria-expanded')==='true'?'e':'x')+
        (node.closest(disabledModelSel)?'d':'n');
    return [src,tag,kind,menu,flags,'a_'+modelKind(node.getAttribute('aria-label')),'t_'+modelKind(modelText(node))].join(':');
}

function inputDiag(selected,implicit=false,modelStep='none'){
    const selectedNow=selectedModel(selected,implicit);
    const extra={};
    if(!selectedNow){
        extra.nearModelCount=models.length;
        extra.modelStep=modelStep;
        const node=model||models[0]||rawModelRecords[0]?.node;
        if(node)extra.modelSummary=modelSummary(node);
    }
    const active=document.activeElement;
    return {editorFound:!!editor,composerReady:composerReady(),lexicalReady:lexicalState()!=='pending',
        lexicalAttr:!!editor?.hasAttribute('data-lexical-editor'),selectedModel:selectedNow,modelCount:rawModelRecords.length,...extra,
        activeIsEditor:!!editor&&active===editor,activeInEditor:!!editor?.contains(active),activeIsBody:active===document.body,
        hasFocus:document.hasFocus(),pageVisible:document.visibilityState==='visible',plusState:plusButton().state,pageKind:pageKind(),
        bodyReady:!!editor?.hasAttribute('data-copilot-bridge-body-ready'),inlineChips:editor?all(chipSel,editor).length:0,
        upperCount:composer?upperAttachments(trayScope()).length:0,
        rawCount:editor?all('a[href]',editor).filter(n=>!n.closest(chipSel)&&visible(n)).length:0};
}

function chooserProbe(extension,mark=false) {
    if(mark){
        markInputs();
        for(const n of new Set([...all(uploadSel),...all(popupSel),...popupButtons()]))n.toggleAttribute(visibleMark,visible(n));
        return;
    }
    const triggers=attachmentTriggers(composer),{node,state}=plusButton();
    return {...uploadChoices().counts,plusState:state,composerReady:composerReady(),triggerCount:triggers.length,
        fixedTrigger:triggers.some(n=>/^PlusMenuButton(Loading)?$/i.test(n.dataset.testid)),
        expanded:node?.getAttribute('aria-expanded')==='true',dialogOpen:all(dialogSel).some(visible),
        pageVisible:document.visibilityState==='visible',
        pageKind:pageKind(),
        inputCount:all('input[type=file]').length,newInputCount:all('input[type=file]:enabled').filter(n=>!n.hasAttribute(seenMark)&&!n.closest(dialogSel)).length,
        directCount:directInputs(extension).length};
}

function markInputs() {
    for(const n of all('input[type=file]'))n.setAttribute('data-copilot-bridge-seen','');
}

function newFileInput() {
    const inputs=all('input[type=file]:not([data-copilot-bridge-seen]):enabled').filter(n=>!n.closest(dialogSel));
    return inputs.length===1&&(inputs[0].id||inputs[0].accept)?inputs[0]:null;
}

function attachmentName(value) {
    return value.normalize('NFKC').toLowerCase().replace(/…|\.{3}/g,'').trim().replace(/^(ファイル|file)\s*:\s*/,'');
}

function chipTypeMatches(value,ext) {
    const label=value.replace(/^\./,'').replace(/\s*(ファイル|file|文書|ドキュメント|document|ワークシート|worksheet|ブック|workbook|プレゼンテーション|presentation)$/,'').trim();
    const kinds={'.txt':/^(txt|text|テキスト|プレーン ?テキスト|plain text)$/,'.md':/^(md|markdown|マークダウン)$/,
        '.pdf':/^(pdf|adobe (acrobat )?pdf)$/,'.docx':/^(docx|(microsoft )?word)$/,'.xlsx':/^(xlsx|(microsoft )?excel)$/,
        '.xlsm':/^(xlsm|(microsoft )?excel)$/,'.pptx':/^(pptx|(microsoft )?powerpoint)$/,'.csv':/^csv$/};
    return Boolean(ext)&&(kinds[ext]?kinds[ext].test(label):label===ext.slice(1));
}

function matchesChip(chip,expected,single,reserved) {
    const elements=[chip,...all('*',chip)];
    const texts=elements.filter(el=>!el.children.length&&el.innerText).map(el=>attachmentName(el.innerText));
    const base=expected.replace(/\.[^.]+$/,'');
    const ext=expected.slice(base.length);
    // An extension-less chip is accepted only when the same chip also states the file type.
    const typeLabels=texts.concat(elements.flatMap(el=>['alt','title','aria-label','data-file-type','data-filetype','data-extension']
        .map(key=>attachmentName(el.getAttribute(key)||'')).filter(Boolean)));
    const typeShown=typeLabels.some(value=>chipTypeMatches(value,ext));
    function matches(value,stem=false){
        if(value===(stem?base:expected))return true;
        if(!reserved||!base||!ext||!value.startsWith(base+' '))return false;
        const full=stem?value+ext:value;
        return full.endsWith(ext)&&!reserved.has(full)&&!reserved.has(value)&&
            /^[1-9][0-9]*$/.test(full.slice(base.length+1,-ext.length));
    }
    return elements.some(el=>[el.title,el.getAttribute('aria-label'),el.innerText].some((value,index)=>{
        if(!value)return false;
        const name=attachmentName(value);
        if(matches(name))return true;
        if(index<2&&(matches(name.replace(/\s*(の削除|を削除する|を削除)$/,''))||
           matches(name.replace(/^(remove|delete|dismiss)\s*:?\s+/,''))||
           matches(name.replace(/^(remove|delete|dismiss)(\s+(attachment|file))?\s*:?\s+/,''))))return true;
        if(!name||!matches(name,true))return false;
        // A separate type label alone must not satisfy a filename such as Excel.xlsx.
        if(chipTypeMatches(name,ext)&&texts.filter(s=>chipTypeMatches(s,ext)).length<2)return false;
        return typeShown;
    }));
}

function inlineAttachments(includeRaw){
    if(editor.hasAttribute('data-copilot-bridge-body-ready'))
        return chipSel+',a[href][data-copilot-bridge-attachment="true"]';
    return includeRaw?chipSel+',a[href]':chipSel;
}
function resetInlineAttachments(){
    if(!editor)return false;
    for(const n of all('[data-copilot-bridge-attachment]',editor))n.removeAttribute('data-copilot-bridge-attachment');
    for(const key of ['body-ready','raw-count','upper-count'])editor.removeAttribute('data-copilot-bridge-'+key);
    return true;
}
function markInlineAttachments(){
    if(!resetInlineAttachments())return false;
    const raw=all('a[href]',editor).filter(n=>!n.closest(chipSel)&&visible(n));
    for(const n of raw)n.setAttribute('data-copilot-bridge-attachment','true');
    editor.setAttribute('data-copilot-bridge-raw-count',raw.length);
    editor.setAttribute('data-copilot-bridge-upper-count',upperAttachments(trayScope()).length);
    editor.setAttribute('data-copilot-bridge-body-ready','true');
    return true;
}
function upperAttachments(scope){
    return all(chipSel,scope).filter(n=>{
        if(editor.contains(n)||n.parentElement.closest(chipSel))return false;
        if(visible(n)||n.closest('[data-overflow-item=true]'))return true;
        if(!n.matches('.fx-Attachment')||n.closest('[data-overflow-item],'+bubble))return false;
        const list=n.closest('.fx-AttachmentList');
        return list&&scope.contains(list)&&all('.fx-AttachmentOverflowMenuButton',list).some(button=>
            visible(button)&&button.closest('.fx-AttachmentList')===list&&!button.closest(bubble));
    });
}
function trayScope(){
    let scope=composer;
    for(let depth=0;scope&&depth<=12;depth++,scope=scope.parentElement){
        if(depth&&(!safeComposerScope(scope)||attachmentTriggers(scope).length>=2))break;
        if(all('.fx-AttachmentList,'+chipSel,scope).some(n=>!editor.contains(n)))return scope;
    }
    return composer;
}

function overflowCount(scope){
    let count=0;
    for(const n of all('button,span,[role=button],[aria-label],[title]',scope)){
        if(!visible(n)||editor.contains(n)||n.contains(editor)||n.closest(chipSel+',[role=tab],[role=tablist],[class*="GroundingCommandBar"]'))continue;
        for(const value of [n.innerText,n.getAttribute('aria-label'),n.title]){
            if(!value)continue;
            for(const match of value.matchAll(/^\s*(?:[+＋]\s*(\d+)|(?:さらに|他|ほか)\s*(\d+)\s*件?|(\d+)\s*more(?:\s+attachments?)?|その他\s*(\d+)\s*個の添付ファイル)\s*$/gi)){
                count=Math.max(count,Number(match[1]||match[2]||match[3]||match[4]));
            }
        }
    }
    return count;
}

function chipEvidence(chip){
    const titles=[],files=[],texts=[],hrefs=[];
    const looksLikeUrl=value=>/https?:\/\/|sharepoint\.com/i.test(value);
    function read(node){
        if(node.nodeType===Node.TEXT_NODE){
            const text=node.data.trim();
            if(looksLikeUrl(text))texts.push(text);
            return;
        }
        if(node.nodeType!==Node.ELEMENT_NODE||node.matches('button,[role=button]'))return;
        if(node!==chip){
            const style=getComputedStyle(node);
            if(node.matches('[aria-hidden=true],[hidden]')||style.display==='none'||style.visibility==='hidden')return;
        }
        if(node.matches('a[href]')){
            const href=node.getAttribute('href').trim();
            if(href)hrefs.push(href);
        }
        const aria=node.getAttribute('aria-label')||'';
        const file=aria.match(/^\s*(?:file|ファイル)\s*[:：]\s*(.*)$/is);
        if(file&&looksLikeUrl(file[1]))files.push(file[1].trim());
        if(looksLikeUrl(node.title))titles.push(node.title.trim());
        for(const child of node.childNodes)read(child);
    }
    read(chip);
    if(hrefs.length){
        const valid=[...hrefs,...titles,...files,...texts].every(value=>value===hrefs[0]);
        return {kind:'raw',url:valid?hrefs[0]:''};
    }
    if(titles.length||files.length||texts.length){
        const valid=titles.length===1&&files.length===1&&texts.length===1&&
            titles[0]===files[0]&&titles[0]===texts[0];
        return {kind:'expanded',url:valid?titles[0]:''};
    }
    return {kind:'name'};
}

function trayReport(names,remote,confirmed,individual,urls,legacy){
    const diag={expected:names.length,inline:0,upper:0,folded:0,overflow:0,busy:0,
        urlEq:0,urlNe:0,nameEq:0,nameNe:0,none:0,rawUrl:0};
    const waiting={status:'waiting',diag},done={status:'done',diag};
    if(!composer)return waiting;
    const scope=trayScope();
    // During individual checks remote describes only the newest file.
    const selector=inlineAttachments(names.length&&!legacy);
    const inline=all(selector,editor).filter(n=>visible(n)&&!n.parentElement.closest(selector));
    const upper=upperAttachments(scope);
    const chips=upper.concat(inline);
    diag.inline=inline.length;
    diag.upper=upper.length;
    diag.folded=upper.filter(n=>!visible(n)).length;
    diag.overflow=overflowCount(scope);
    diag.busy=all(busySel,scope).filter(n=>visible(n)&&
        n.closest('.fx-AttachmentList,[data-lexical-decorator],'+chipSel)).length;
    if(scope.querySelector('[data-error=true]')||[...chips,...all('[role=alert]').filter(n=>visible(n)&&!n.closest(bubble))].some(n=>/upload failed|failed to upload|アップロードに失敗|添付できません/i.test(label(n))))return {status:'failed',diag};

    const evidence=chips.map(chipEvidence);
    const choices=names.map((name,i)=>{
        const url=urls[i];
        const exact=chips.map((chip,j)=>{
            if(j>=upper.length&&!url&&!(remote&&!urls.length))return false;
            const item=evidence[j];
            if(item.kind!=='name')return !!url&&item.url===url;
            if(name)return matchesChip(chip,attachmentName(name),names.length===1);
            return !url&&chip.matches('.fai-ChatInputEntity');
        });
        if(!name||url||exact.some(Boolean))return exact;
        const reserved=new Set(names.filter(Boolean).map(attachmentName));
        return chips.map((chip,j)=>j<upper.length&&evidence[j].kind==='name'&&
            matchesChip(chip,attachmentName(name),names.length===1,reserved));
    });
    for(const [j,item] of evidence.entries()){
        const matched=choices.some(row=>row[j]);
        if(item.kind==='raw')diag.rawUrl++;
        if(item.kind!=='name')diag[matched?'urlEq':'urlNe']++;
        else if(matched)diag.nameEq++;
        else if(label(chips[j]))diag.nameNe++;
        else diag.none++;
    }
    if(diag.busy)return waiting;
    const frozen=Number(editor.getAttribute('data-copilot-bridge-raw-count'));
    if(frozen){
        const marked=inline.filter(n=>n.matches('a[href][data-copilot-bridge-attachment="true"]')).length;
        const promoted=Math.max(0,upper.length-Number(editor.getAttribute('data-copilot-bridge-upper-count')));
        if(marked+promoted<frozen)return waiting;
    }
    if(names.length>3){
        const required=names.length-(individual?1:0);
        if(confirmed.length!==required||!confirmed.every((name,i)=>name===names[i]))return waiting;
    }
    // A resolved name can match more than one item. Reassign it if another item needs that chip.
    const dual=!individual&&!legacy&&urls.length&&inline.length&&upper.length===names.length;
    const candidates=dual?upper:chips;
    const owner=new Map();
    function assign(i,seen){
        for(const j of candidates.keys()){
            if(!choices[i][j]||seen.has(j))continue;
            seen.add(j);
            if(!owner.has(j)||assign(owner.get(j),seen)){
                owner.set(j,i);
                return true;
            }
        }
        return false;
    }
    if(legacy&&!remote&&individual&&names.length>3&&chips.length<names.length&&!diag.folded){
        if(assign(names.length-1,new Set()))return done;
        return chips.length===3&&diag.overflow===names.length-3&&
            names.slice(0,3).every((_,i)=>assign(i,new Set()))?done:waiting;
    }
    if(!legacy&&individual&&remote){
        const latest=choices[names.length-1];
        const above=latest.slice(0,upper.length).filter(Boolean).length;
        const inside=latest.slice(upper.length).filter(Boolean).length;
        return above===1||inside===1?done:waiting;
    }
    if(candidates.length!==names.length||diag.folded!==diag.overflow)return waiting;
    if(!individual&&urls.length){
        const locals=urls.filter(url=>!url).length;
        if(upper.length>locals&&upper.length<names.length)return waiting;
        const inside=evidence.slice(upper.length);
        if(inside.some(item=>item.kind!==inside[0].kind))return waiting;
        if(dual){
            const inlineOwner=new Map();
            for(const [j,item] of inside.entries()){
                if(!item.url||inlineOwner.has(item.url)||!choices.some(row=>row[upper.length+j]))return waiting;
                inlineOwner.set(item.url,j);
            }
        }
    }
    return names.every((_,i)=>assign(i,new Set()))?done:waiting;
}

function tray(names,remote,confirmed,individual,urls=[]){
    return trayReport(names,remote,confirmed,individual,urls,arguments.length===4).status;
}
function limitScope(text) {
    return /今週の[^。]{0,100}(?:利用上限|アクセスを(?:使用|使い切))|週次の(?:利用)?上限|月曜(?:日)?にに?\s*再び|weekly\b|again on Monday|access for this week/i.test(text.replace(/\s+/g,' '))?'weekly':'transient';
}

function modelLimit(text) {
    const message=text.replace(/\s+/g,' ').replace(/usage limits?\s+apply|利用上限が適用されます/gi,'');
    return limitScope(message)==='weekly'||/利用上限|上限に達し|usage limit|limit reached|out of messages|(?:今週|今日|本日)の[^。]*アクセスを使用しました|アクセスを使い切りました|現在(?:は|[、,])?\s*(?:Auto|オート|自動)\s*を使用しています|used your\b[^\n]*?\baccess|switched to Auto/i.test(message);
}

// 日次の上限は、返答の代わりに短い知らせの吹き出しだけが届く。
// 上限の話題を扱う本物の返答と混ざらないよう、決まった文型の短い吹き出しに限る。
// 吹き出しの文字には、前に「Copilot said:」、後ろに「フィードバックの共有」などの部品名が付く。
function limitReply(n) {
    if(n.closest('pre,code,blockquote'))return false;
    const text=n.innerText.replace(/\s+/g,' ').trim();
    if(text.length>=280||n.querySelector('pre,code,table,ul,ol,h1,h2,h3,h4,blockquote'))return false;
    const message=text.replace(/^Copilot (?:said:|の発言[:：])\s*/i,'').replace(/\s*(?:フィードバックの共有|Share feedback)$/i,'');
    if(limitScope(message)==='weekly'&&/^(?:今週の[^。]{1,80}(?:利用上限に達しました|アクセスを(?:使用しました|使い切りました))|現在(?:は|[、,])?\s*(?:Auto|オート|自動)\s*を使用しています|(?:Claude )?(?:Sonnet|Opus|GPT)[\w. -]*は月曜(?:日)?にに?再び使用できます)(?:。(?:現在(?:は|[、,])?\s*(?:Auto|オート|自動)\s*を使用しています|(?:Claude )?(?:Sonnet|Opus|GPT)[\w. -]*は月曜(?:日)?にに?再び使用できます))*。?$/i.test(message))return true;
    if(limitScope(message)==='weekly'&&/^(?:You(?:['’]ve| have) (?:reached|used) (?:the|your) weekly (?:usage )?limit|(?:You can use )?(?:Claude )?(?:Sonnet|Opus|GPT)[\w. -]* again on Monday)[^.]*\.?$/i.test(message))return true;
    const [first,...rest]=message.split('。');
    if(rest.length){
        const access=/^(?:今週|今日|本日)の\s*(?:[^。]{0,50}モデル|(?:Claude )?(?:Sonnet|Opus|Haiku|GPT|Claude)[\w. -]{0,30})\s*(?:への|の)?(?:利用可能な)?(?:優先)?アクセスを(?:使用しました|使い切りました)$/i;
        const reached=/^(?:(?:この)?モデル|(?:Claude )?(?:Sonnet|Opus|Haiku|GPT|Claude)[\w. -]{0,30}(?:モデル)?)\s*の(?:利用)?上限に達しました$/i;
        return (access.test(first)||reached.test(first))&&/^(?:(?:別の(?:利用可能な)?モデルを選択(?:してください|するか、明日まで待ってから[^。]{1,50}を再度使用することができます)?|現在(?:は|[、,])?\s*(?:Auto|オート|自動)\s*を使用しています)。?)?$/i.test(rest.join('。').trim());
    }
    const model=/(?:Claude(?: (?:Sonnet|Opus|Haiku))?|Sonnet|Haiku|Opus|GPT|Copilot)(?:[ -]?\d+(?:\.\d+)*)?(?: model)?|this model/i;
    const used=new RegExp("^You(?:['’]ve| have) used (?:all (?:of )?)?your (?:weekly |daily )?(?:(?:"+model.source+") )?access(?: for (?:today|this week|"+model.source+"))?$",'i');
    const reached=new RegExp("^You(?:['’]ve| have) reached (?:the|your) usage limit for (?:"+model.source+")$",'i');
    const main=message.replace(/\.?\s+(?:Select another model|Switched to Auto)[.!]?$/i,'').replace(/\.$/,'');
    return used.test(main)||reached.test(main);
}

function visibleBanners() {
    const candidates=all('[role=alert],[role=status],[data-testid*="banner" i],.fui-MessageBar,[class*="MessageBar"],[class*="ChatInput__banner"],[data-testid="above-input"]')
        .filter(n=>visible(n)&&!n.closest(bubble)&&!n.querySelector(bubble)&&
            (!editor||!n.contains(editor))&&!n.querySelector(chipSel)&&!n.closest(chipSel));
    return candidates.filter(n=>!candidates.some(m=>m!==n&&m.contains(n)));
}

// Messages that belong to the previous turn. A tab that still shows one is not ready for the next chat.
function residualError() {
    return visibleBanners().some(n=>
        /アクセス(?:が|は)?(?:ブロック|拒否)|access (?:is |has been )?(?:blocked|denied)|セキュリティ確認|security check|混雑|high demand|policy violation|cannot assist|cannot help|ポリシー違反|対応できません|応答が中断|interrupted|エラー|error|問題が発生|something went wrong|失敗しました|failed/i.test(n.innerText));
}

function clearStaleBanners() {
    for(const n of all('[data-copilot-bridge-stale]'))delete n.dataset.copilotBridgeStale;
    return true;
}

function markStaleBanners() {
    for(const n of visibleBanners()){
        if(modelLimit(n.innerText))n.dataset.copilotBridgeStale=n.innerText;
    }
    return true;
}

const plainHeader=/^\s*Plain Text(?=\s|コピー|Copy|1|$)\s*(?:(?:コピー|Copy)\s*)?(?:1(?!\d)\s*)?/i;
const toolbar=/^(?:Plain Text|テキスト|Text|JSON|Python|PowerShell|Bash|Shell|Copy|コピー)(?:\s*(?:Copy|コピー))?(?:\s*1)?$/i;

// The language and copy-button bar just above a code block, or undefined when the neighbour is content.
function codeHeader(pre,root) {
    for(let block=pre;block!==root;block=block.parentElement){
        let header=block.previousSibling;
        while(header && header.nodeType===3 && !header.textContent.trim())header=header.previousSibling;
        if(!header)continue;
        if(header.nodeType===1 && !header.matches('pre,code,p,li') && !header.querySelector('pre,p,li') &&
            (header.matches('button,[role=button]') || header.querySelector('button,[role=button]') ||
             toolbar.test(header.textContent.trim())))return header;
        return;
    }
}

const uiActionRx=/^(?:(?:コードを)?コピー(?:する)?|copy(?: code| link)?|共有(?:する)?|share|編集(?:する)?|edit(?: in .*)?|再生成|regenerate|フィードバック.*|feedback.*|(?:good|bad) response|いいね|よくないね|展開(?:する)?|expand|折りたたむ|collapse|もっと見る|show more|show less|ダウンロード|download|閉じる|close)$/i;
const blockTags=new Set('ADDRESS,ARTICLE,ASIDE,BLOCKQUOTE,DD,DETAILS,DIV,DL,DT,FIGCAPTION,FIGURE,FOOTER,FORM,H1,H2,H3,H4,H5,H6,HEADER,HR,LI,MAIN,NAV,OL,P,PRE,SECTION,SUMMARY,TABLE,UL'.split(','));
const languageNames={'plain text':'text','plaintext':'text','テキスト':'text','c#':'csharp','c++':'cpp','f#':'fsharp','shell script':'shell','objective-c':'objectivec'};

function languageName(value) {
    const name=(value||'').trim().toLowerCase();
    if(languageNames[name])return languageNames[name];
    return /^[a-z][a-z0-9+#._-]{0,30}$/.test(name)?name:'';
}

function codeLanguage(pre,header) {
    const near=[...all('code',pre),pre,...all('[data-language],[data-lang]',pre)];
    if(pre.parentElement&&all('pre',pre.parentElement).length===1)near.push(pre.parentElement);
    for(const n of near){
        const found=/(?:^|\s)lang(?:uage)?-([^\s]+)/.exec(n.getAttribute('class')||'');
        const name=languageName(found?found[1]:n.dataset.language||n.dataset.lang);
        if(name)return name;
    }
    const inner=Array.from(pre.children).find(n=>!n.matches('code')&&!n.querySelector('code')&&n.querySelector('button,[role=button]'));
    if(!header&&!inner)return '';
    const bar=(header||inner).cloneNode(true);
    all('button,[role=button]',bar).forEach(n=>n.remove());
    const own=bar.matches('button,[role=button]')?'':bar.textContent.trim();
    return languageName(own.replace(/\s*(?:copy|コピー)?\s*1?$/i,''));
}

// Code blocks are not always drawn as <pre><code>. The helpers below serve richReply only; latest().text never uses them.
const namedCodeSel='[data-testid*="codeBlock" i],[data-testid*="code-block" i],[class*="codeBlock" i],[class*="code-block" i],[role="code"],.monaco-editor,.cm-editor';
const looseCodeRx=/(?:^|[^a-z])code|[a-z]Code/;
const codePartRx=/code[\w-]*?(?:header|toolbar|title|language|label|actions?|footer|button)(?:bar|row|container|text|name|group)?(?![a-z])/i;
const proseSel='h1,h2,h3,h4,h5,h6,ul,blockquote,th,pre';
const knownLanguageRx=/^(?:plain ?text|テキスト|text|txt|json[5lc]?|python|py|powershell|pwsh|bash|shell(?: script)?|sh|zsh|cmd|bat(?:ch)?|javascript|js|jsx|typescript|ts|tsx|html?|xml|css|scss|less|(?:t-?|pl\/)?sql|kql|kusto|dax|vba|vb(?:\.net)?|c|c\+\+|cpp|c#|csharp|f#|fsharp|java|kotlin|swift|objective-c|go|rust|ruby|php|perl|r|scala|dart|lua|matlab|julia|haskell|groovy|ya?ml|toml|ini|csv|markdown|md|latex|mermaid|diff|dockerfile|makefile|graphql|http|terraform|bicep|cobol|fortran|assembly)$/i;
const virtualCodeSel='.scriptor-codeblock-virtualized,[data-virtualized-code-find-root],[data-line-index]';
const partNames=n=>(n.getAttribute('class')||'')+' '+(n.dataset.testid||'');
const hasCode=n=>n.matches('code')||!!n.querySelector('code');
// A button that wraps the code itself is content, not a control.
const isControl=n=>n.matches('button,[role=button]')&&!n.querySelector('pre,code,table');
const holdsControl=n=>isControl(n)||all('button,[role=button]',n).some(isControl);
const isCopy=n=>/コピー|copy/i.test(label(n)||n.textContent);
const solid=node=>Array.from(node.childNodes).filter(n=>n.nodeType===1||(n.nodeType===3&&!!n.data.trim()));
const bareText=n=>n.nodeType===3?n.data:n.nodeType!==1||isControl(n)?'':Array.from(n.childNodes,bareText).join('');
const barText=n=>bareText(n).replace(/\s+/g,' ').trim().replace(/\s+1$/,'');

// Read the code inside one block. twins maps the detached copy to the page, where the layout is known.
// bar tells whether a language or copy-button bar was found, extra whether text outside <code> was left out.
function readCode(host,twins) {
    const style=n=>getComputedStyle(twins.get(n)||n);
    const isPre=host.tagName==='PRE',select=style(host).userSelect;
    const collapses=n=>!/^(?:pre|break)/.test(style(n).whiteSpace);
    const ownLine=(n,own=style(n))=>{
        const outer=style(n.parentElement);
        // Every child of a row-shaped flex box reports a block display.
        if(/flex/.test(outer.display)&&!/^column/.test(outer.flexDirection))return false;
        return blockTags.has(n.tagName)||/^(?:block|flex|grid|list-item|table|table-row|flow-root)$/.test(own.display)||
            n.matches('[data-line]')||/(?:^|\s)(?:code-?|cm-|view-)?line(?:\s|$)/i.test(n.getAttribute('class')||'');
    };
    const gutter=(n,own)=>/^\s*\d[\s\d]*$/.test(n.textContent)&&(/line-?num|lineno|gutter/i.test(n.getAttribute('class')||'')||
        n.getAttribute('aria-hidden')==='true'||(own.userSelect==='none'&&select!=='none'));

    // Copilot draws a block as one element per line. The line numbers and the language live outside those elements,
    // and the lines can arrive after the bar above them.
    if(host.matches(virtualCodeSel)||host.querySelector(virtualCodeSel)){
        const rows=new Map(all('[data-line-index]',host).map(n=>[Number(n.dataset.lineIndex),n.textContent.replace(/\r?\n$/,'')]));
        const name=host.querySelector('[data-testid*="code-identity" i]');
        const code=[...rows].sort((a,b)=>a[0]-b[0]).map(row=>row[1]).join('\n').replace(/\u00A0/g,' ');
        return {language:name?languageName(barText(name)):'',code:code.trim()?code.replace(/\s+$/,''):'',bar:true,extra:false};
    }

    const skip=new Set();
    let language='',bar=false;
    const drop=n=>{language=language||languageName(barText(n));skip.add(n);bar=true;};
    for(const n of all('*',host)){
        if(!n.closest('code')&&!hasCode(n)&&!skip.has(n.parentElement)&&(codePartRx.test(partNames(n))||
            (/header|toolbar/i.test(partNames(n))&&(holdsControl(n)||knownLanguageRx.test(barText(n))))))drop(n);
    }
    let inner=host,kids;
    while((kids=solid(inner).filter(n=>!skip.has(n))).length===1&&kids[0].nodeType===1&&!kids[0].matches('code,br'))inner=kids[0];
    while(kids.length>1&&kids[0].nodeType===1&&!hasCode(kids[0])){
        const first=kids[0],text=barText(first),known=knownLanguageRx.test(text);
        const beside=kids[1].nodeType===1&&holdsControl(kids[1]);
        if(!(holdsControl(first)?!text||known||languageName(text)||/^[\w.-]+\.\w{1,8}$/.test(text):known&&(beside||!isPre)))break;
        drop(first);
        kids.shift();
    }
    bar=bar||all('button,[role=button]',host).some(n=>isControl(n)&&isCopy(n));

    let extra='';
    const read=(node,inside)=>{
        let out='';
        for(const child of node.childNodes){
            if(child.nodeType===3){
                if(!inside){extra+=child.data;continue;}
                const near=[child.previousElementSibling,child.nextElementSibling];
                if(!child.data.trim()&&collapses(node)&&near.some(n=>n&&ownLine(n)))continue;
                out+=child.data;
                continue;
            }
            if(child.nodeType!==1||skip.has(child)||isControl(child)||child.matches('[role=status],[role=tooltip]'))continue;
            if(child.tagName==='BR'){if(inside)out+='\n';continue;}
            const own=style(child),code=hasCode(child);
            if(gutter(child,own)||(own.display==='none'&&!code))continue;
            const text=read(child,inside||child.tagName==='CODE');
            if(!inside&&!code)continue;
            if(!ownLine(child,own)){out+=text;continue;}
            if(out&&!out.endsWith('\n'))out+='\n';
            out+=text;
            const next=child.nextSibling;
            if(next&&!text.endsWith('\n')&&!(next.nodeType===3&&/^\r?\n/.test(next.data)&&!collapses(node)))out+='\n';
        }
        return out;
    };
    const monaco=host.querySelector('.view-lines');
    let code;
    if(monaco){
        // Monaco places its lines by position, not in document order.
        code=all('.view-line',monaco).map(n=>[parseFloat(n.style.top)||0,n.textContent]).sort((a,b)=>a[0]-b[0]).map(n=>n[1]).join('\n');
    }else{
        const body=host.querySelector('.cm-content')||host;
        code=read(body,body.tagName==='CODE'||!all('code',body).some(n=>n.textContent.trim()));
    }
    code=code.replace(/\r\n?/g,'\n').replace(plainHeader,'');
    code=isPre?code.replace(/^\n/,'').replace(/\n+$/,''):code.replace(/ /g,' ').replace(/^(?:[^\S\n]*\n)+/,'').replace(/\s+$/,'');
    return {language,code,bar,extra:!/^[\s\d]*$/.test(extra)};
}

// Turn code blocks drawn without <pre> into <pre>, and return the language and code of every block.
function findCode(root,twins) {
    const found=new Map();
    // Blocks whose bar is on the page while the code is not.
    found.pending=0;
    const replace=(host,read,language)=>{
        const pre=document.createElement('pre');
        pre.textContent=read.code;
        found.set(pre,{language:codeLanguage(host)||language||read.language,code:read.code});
        host.replaceWith(pre);
    };
    const free=n=>root.contains(n)&&!n.closest('pre,button,[role=button]');
    for(const n of all(namedCodeSel+',[data-testid*="code" i]',root)){
        const named=n.matches(namedCodeSel);
        if(!free(n)||(!named&&!looseCodeRx.test(n.dataset.testid))||n.querySelector(proseSel))continue;
        if(!hasCode(n)&&codePartRx.test(partNames(n)))continue;
        // A wrapper around prose or several blocks is not a block; its parts are looked at on their own.
        const parts=all(namedCodeSel,n).filter(p=>hasCode(p)||!codePartRx.test(partNames(p)));
        const paragraphs=all('p',n);
        if(paragraphs.length&&(!named||(parts.length&&paragraphs.some(p=>!parts.some(o=>o.contains(p))))))continue;
        if(all('button,[role=button]',n).filter(b=>isControl(b)&&isCopy(b)).length>1)continue;
        const read=readCode(n,twins);
        if(!read.code){if(named&&read.bar){n.remove();found.pending++;}continue;}
        if((read.extra||(paragraphs.length&&!parts.length))&&!read.bar)continue;
        const lines=read.code.includes('\n'),live=getComputedStyle(twins.get(n)||n);
        const boxed=blockTags.has(n.tagName)||n.tagName.includes('-')||/^(?:block|flex|grid)$/.test(live.display);
        if(lines||read.bar||(boxed&&(named||hasCode(n)||/mono|consolas|courier/i.test(live.fontFamily))))replace(n,read);
    }
    // A language and copy-button bar followed by a body, without any telling name.
    for(const button of all('button,[role=button]',root)){
        if(!root.contains(button)||button.closest('pre')||!isControl(button)||((label(button)||button.textContent.trim())&&!isCopy(button)))continue;
        let bar=button;
        for(let up=bar.parentElement;up!==root&&!up.querySelector('pre,code');up=up.parentElement){
            const text=barText(up);
            if(text&&!knownLanguageRx.test(text))break;
            bar=up;
        }
        const around=solid(bar.parentElement),at=around.indexOf(bar),body=around[at+1];
        if(!body||body.nodeType!==1||body.matches('p,'+proseSel)||body.querySelector('p,'+proseSel)||holdsControl(body))continue;
        let language=barText(bar),lead;
        if(!language&&at&&around[at-1].nodeType===1&&!hasCode(around[at-1])){lead=around[at-1];language=barText(lead);}
        if(!knownLanguageRx.test(language)){language='';lead=null;}
        const read=readCode(body,twins);
        if(!read.code||read.extra||(!language&&!hasCode(body)))continue;
        // Lines may sit beside the bar without a box of their own.
        const rest=around.slice(at+2);
        if(!hasCode(body)&&bar.parentElement!==root&&(lead?at===1:at===0)&&rest.length&&
            rest.every(n=>n.nodeType===1&&n.tagName===body.tagName&&n.className===body.className&&!holdsControl(n)&&!n.querySelector('p,'+proseSel))){
            read.code=[body,...rest].map(n=>readCode(n,twins).code).join('\n');
            rest.forEach(n=>n.remove());
        }
        replace(body,read,languageName(language));
        bar.remove();
        if(lead)lead.remove();
    }
    // <code> standing alone as a block. Code inside a sentence, a table cell or a heading stays inline.
    for(const n of all('code',root)){
        if(!free(n)||n.closest('td,th,a,h1,h2,h3,h4,h5,h6')||n.querySelector('pre'))continue;
        let edge=n;
        while(edge.parentElement!==root&&edge.parentElement.tagName==='SPAN'&&solid(edge.parentElement).length===1)edge=edge.parentElement;
        const around=solid(edge.parentElement),at=around.indexOf(edge);
        if([around[at-1],around[at+1]].some(o=>o&&(o.nodeType===3||!(blockTags.has(o.tagName)||o.tagName==='BR'))))continue;
        const read=readCode(n,twins);
        const boxed=!edge.parentElement.matches('p,li')&&/^(?:block|grid)$/.test(getComputedStyle(twins.get(n)||n).display);
        if(read.code&&(read.code.includes('\n')||boxed))replace(n,read);
    }
    for(const pre of all('pre',root)){
        if(pre.parentElement.closest('pre'))continue;
        const header=codeHeader(pre,root);
        const bar=header&&!header.querySelector('code,table,h1,h2,h3,h4,h5,h6,blockquote')&&!header.matches('table,h1,h2,h3,h4,h5,h6,blockquote')&&
            barText(header).length<=60?header:undefined;
        const own=found.get(pre)||readCode(pre,twins);
        found.set(pre,{language:codeLanguage(pre,bar)||own.language,code:own.code});
        if(bar)bar.remove();
    }
    return found;
}

const fenceFor=(text,least)=>'`'.repeat(Math.max(least,...(text.match(/`+/g)||[]).map(run=>run.length+1)));

// Rebuild Markdown, code blocks and citations from a copy of the answer without its reasoning and tool panels.
function richReply(reply) {
    const root=reply.cloneNode(true),shown=all('*',reply);
    const twins=new WeakMap(all('*',root).map((n,i)=>[n,shown[i]]));
    // Whether the page shows line breaks inside text as they are.
    const keepLines=/pre/.test(getComputedStyle(reply).whiteSpace);
    all(panelSel,root).forEach(n=>n.remove());
    all('style,script,svg,template',root).forEach(n=>n.remove());
    const codeBlocks=[],citations=[],codes=findCode(root,twins),seen=new Set();
    all('button,[role=button]',root).forEach(n=>{
        const name=label(n)||n.textContent.trim();
        if(isControl(n)&&(!name||uiActionRx.test(name)))n.remove();
    });
    all('h5,h6',root).forEach(n=>{if(/^Copilot(?: said)?\s*[:：]?$/i.test(n.textContent.trim()))n.remove();});
    const webUrl=a=>/^https?:$/.test(a.protocol)?a.href:'';
    for(const a of all('a[href]',root)){
        const url=webUrl(a),shown=a.textContent.replace(/\s+/g,' ').trim();
        const named=(a.getAttribute('aria-label')||a.title||'').trim();
        if(!url||seen.has(url)||uiActionRx.test(shown||named)||/^https:\/\/asyncgw\.teams\.microsoft\.com\//i.test(url))continue;
        seen.add(url);
        citations.push({title:(/^[\[(]?\d{0,3}[\])]?$/.test(shown)?named||shown:shown)||a.hostname,url});
    }
    const wrap=(text,mark)=>{
        const [,before,body,after]=/^(\s*)([\s\S]*?)(\s*)$/.exec(text);
        return body?before+mark+body+mark+after:text;
    };
    // Whitespace on both sides of a tag boundary shows as one space.
    const glue=(a,b)=>!keepLines&&/ $/.test(a)&&b.startsWith(' ')?a+b.slice(1):a+b;
    function inline(node,cell) {
        if(node.nodeType===3)return keepLines?node.data:node.data.replace(/[ \t\r\n\f]+/g,' ');
        if(node.nodeType!==1)return '';
        const tag=node.tagName;
        if(tag==='BR')return '\n';
        if(tag==='PRE')return codeSpan(block(node),cell);
        if(tag==='CODE')return codeSpan(node.textContent,cell);
        if(tag==='IMG'){
            const alt=(node.alt||'').trim();
            return /^https?:/i.test(node.src)?`![${alt}](${node.src})`:alt;
        }
        if(tag==='INPUT')return node.type==='checkbox'?(node.checked?'[x] ':'[ ] '):'';
        const text=Array.from(node.childNodes,n=>inline(n,cell)).reduce(glue,'');
        if(tag==='STRONG'||tag==='B')return node.parentElement.closest('strong,b')?text:wrap(text,'**');
        if(tag==='EM'||tag==='I')return node.parentElement.closest('em,i')?text:wrap(text,'*');
        if(tag==='DEL'||tag==='S')return wrap(text,'~~');
        if(tag==='A'&&node.hasAttribute('href')){
            const url=webUrl(node),shown=text.replace(/\s+/g,' ').trim();
            if(!url||!shown||uiActionRx.test(shown))return text;
            return `[${shown.replace(/([\[\]])/g,'\\$1')}](${url.replace(/\(/g,'%28').replace(/\)/g,'%29')})`;
        }
        return blockTags.has(tag)?'\n'+text+'\n':text;
    }
    function codeSpan(text,cell) {
        if(!text)return '';
        const mark=fenceFor(text,1),pad=/^`|`$/.test(text)?' ':'';
        return cell?text.split('\n').filter(Boolean).map(line=>mark+pad+line+pad+mark).join('\n'):mark+pad+text+pad+mark;
    }
    const tidy=text=>text.split('\n').map(line=>line.trim()).join('\n').replace(/\n{3,}/g,'\n\n').trim();
    const block=pre=>{
        const found=codes.get(pre);
        codeBlocks.push(found);
        return found.code;
    };
    const indent=(text,pad)=>text.split('\n').map((line,i)=>i&&line?pad+line:line).join('\n');
    function list(node) {
        let number=node.tagName==='OL'?(parseInt(node.getAttribute('start'),10)||1):0;
        const items=[];
        for(const child of node.children){
            if(child.tagName!=='LI'){
                // Some editors place a nested list beside its item instead of inside it.
                if(/^[OU]L$/.test(child.tagName)&&items.length)items.push('  '+indent(list(child),'  '));
                continue;
            }
            if(number&&child.hasAttribute('value'))number=parseInt(child.getAttribute('value'),10)||number;
            const mark=number?`${number++}. `:'- ';
            items.push(mark+indent(children(child,true),' '.repeat(mark.length)));
        }
        return items.join('\n');
    }
    function table(node) {
        const rows=all('tr',node).filter(r=>r.closest('table')===node).map(r=>
            all('th,td',r).filter(c=>c.closest('tr')===r).flatMap(c=>{
                const text=tidy(inline(c,true)).replace(/\|/g,'\\|').replace(/\n+/g,'<br>');
                return [text,...Array(Math.min(50,Math.max(1,c.colSpan||1))-1).fill('')];
            })).filter(r=>r.length);
        if(!rows.length)return '';
        const width=Math.max(...rows.map(r=>r.length));
        const line=cells=>'| '+Array.from({length:width},(_,i)=>cells[i]||'').join(' | ')+' |';
        return [line(rows[0]),line(Array(width).fill('---')),...rows.slice(1).map(line)].join('\n');
    }
    const hasBlock=node=>node.nodeType===1&&(blockTags.has(node.tagName)||Array.from(node.childNodes).some(hasBlock));
    function children(node,tight) {
        const parts=[];
        let run='';
        const flush=()=>{
            const text=tidy(run);
            if(text)parts.push({text,list:false});
            run='';
        };
        for(const child of node.childNodes){
            if(!hasBlock(child)){run=glue(run,inline(child));continue;}
            flush();
            const text=single(child);
            if(text)parts.push({text,list:/^[OU]L$/.test(child.tagName)});
        }
        flush();
        return parts.map((part,i)=>(i?(tight&&part.list?'\n':'\n\n'):'')+part.text).join('');
    }
    function single(node) {
        const tag=node.tagName;
        if(/^H[1-6]$/.test(tag)){
            const text=tidy(inline({nodeType:1,tagName:'SPAN',childNodes:node.childNodes})).replace(/\n+/g,' ');
            return text&&'#'.repeat(Number(tag[1]))+' '+text;
        }
        if(tag==='PRE'){
            const code=block(node),fence=fenceFor(code,3);
            return fence+codes.get(node).language+'\n'+code+(code?'\n':'')+fence;
        }
        if(tag==='TABLE')return table(node);
        if(tag==='UL'||tag==='OL')return list(node);
        if(tag==='BLOCKQUOTE')return children(node).split('\n').map(line=>line?'> '+line:'>').join('\n');
        if(tag==='HR')return '---';
        return children(node);
    }
    return {markdown:children(root).trim(),codeBlocks,citations,pendingCode:codes.pending};
}

// Lines of a long page may be drawn only near the visible area.
function revealCode() {
    const waiting=all('.scriptor-codeblock-virtualized').filter(n=>!n.querySelector('[data-line-index]'));
    if(waiting.length)waiting.at(-1).scrollIntoView({block:'center'});
    return waiting.length;
}

function latest() {
    const user=all(userSel).at(-1);
    const after=n=>user&&!!(user.compareDocumentPosition(n)&Node.DOCUMENT_POSITION_FOLLOWING);
    const banners=visibleBanners();
    const bannerScope=hasLimitBanner(banners),bannerLimit=!!bannerScope;
    const outer=nodes=>nodes.filter(n=>!nodes.some(o=>o!==n&&o.contains(n)));
    const current=n=>after(n)&&visible(n)&&!n.closest(panelSel+','+userSel);
    const articles=outer(all('[role=article]').filter(current));
    const answers=outer(all(answerSel).filter(current));
    const shell=articles.filter(n=>!answers.some(a=>n.contains(a)||a.contains(n))).at(-1);
    const shellText=shell?shell.innerText.replace(/\s+/g,' ').trim():'';
    const refusedText=/policy violation|cannot assist|cannot help|ポリシー違反|対応できません/i;
    const temporary=text=>!refusedText.test(text)&&/エラーが発生|問題が発生|一時的に利用できません|応答できませんでした|something went wrong|temporarily unavailable|couldn['’]t\s+respond/i.test(text);
    const body=shellText.replace(/^Copilot(?:\s+(?:said|の発言))?[:：]?\s*/i,'')
        .replace(/(?:\s*(?:再試行|再生成|Retry|Try again|フィードバック(?:の共有)?|(?:Share )?feedback))+$/i,'').trim();
    let shellKind=!shell?'none':!body?'empty':'other';
    if(shellKind==='other'&&shellText.length<280&&!shell.querySelector('pre,code,table,ul,ol,h1,h2,h3,h4,blockquote')){
        if(modelLimit(shellText))shellKind='limit';
        else if(temporary(shellText))shellKind='error';
    }
    const counts={shellKind,shellLen:shellText.length,bannerError:banners.some(n=>temporary(n.innerText)),
        bannerTextCount:banners.filter(n=>n.innerText.trim()).length,bannerLimit,answerCount:answers.length,articleCount:articles.length,bannerCount:banners.length};
    const notices=outer([...new Set([...articles,...answers])]).filter(limitReply);
    const limit=bannerLimit||notices.length>0;
    counts.limitScope=bannerScope==='weekly'||notices.some(n=>limitScope(n.innerText)==='weekly')||
        (shellKind==='limit'&&limitScope(shellText)==='weekly')?'weekly':'transient';
    const security=banners.some(n=>/セキュリティ確認|security check/i.test(n.innerText));
    const blocked=banners.some(n=>/混雑|high demand/i.test(n.innerText));
    const refused=refusedText.test(shellText)||banners.some(n=>after(n)&&refusedText.test(label(n)));
    const truncated=banners.some(n=>after(n)&&/応答が中断|response was interrupted/i.test(label(n)))||
        buttons.some(n=>after(n)&&!n.closest(bubble)&&/^(生成を続ける|続けて生成|continue generating)$/i.test(label(n)));
    const reply=answers.at(-1);
    const panels=all(panelSel).filter(n=>(after(n)||(reply&&reply.contains(n)))&&!n.parentElement.closest(panelSel));
    const toolText=panels
        .flatMap(panel=>all('pre,code',panel).filter(n=>!n.parentElement.closest('pre,code')))
        .map(n=>{
            const code=all('code',n);
            return code.length?code.map(c=>c.textContent).join(''):n.textContent;
        }).join('\n');
    const progress=all(panelSel+',[role=status],summary,span').filter(n=>after(n)&&visible(n)&&!n.closest(userSel+','+answerSel)&&
        (/推論しています|Thinking\.\.\.|Reasoning\.\.\./i.test(n.innerText)||(/コーディングと実行|Coding and executing/i.test(n.innerText)&&n.closest('[role=status],[aria-busy=true]')))&&n.innerText.length<120);
    const activity=[...new Set([...panels,...progress,...all('[role=status]').filter(n=>after(n)&&visible(n))])]
        .map(n=>n.innerText||n.textContent||'').join('\n').trim()
        .replace(/\d+(?::\d+)+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:\u6642\u9593|\u5206|\u79d2|ms|[hms](?![a-z]))/gi,'#');
    const activityLen=activity.length;
    let activityHash=2166136261;
    for(let i=0;i<activityLen;i++) activityHash=Math.imul(activityHash^activity.charCodeAt(i),16777619)>>>0;
    const busy=all(busySel+',button').some(n=>after(n)&&visible(n)&&(n.matches(busySel)||/^(停止|生成を停止|応答を停止|Stop|Stop generating|Stop responding)$/i.test(label(n))));
    const links=reply?all('a[href]',reply).filter(n=>!n.closest(panelSel)&&(/^(sandbox:\/mnt\/data\/|https:\/\/asyncgw\.teams\.microsoft\.com\/v1\/objects\/)/i.test(n.href)||n.href.startsWith('blob:'+location.origin+'/')||(/^https:\/\/(?:[a-z0-9-]+\.sharepoint\.com|1drv\.ms|onedrive\.live\.com)\//i.test(n.href)&&!/:f:|%3af%3a/i.test(n.pathname)))):[];
    if(!reply)return {text:'',toolText,activityHash,activityLen,links,...counts,limit,security,blocked,refused,truncated,busy,progress:progress.length,markdown:'',codeBlocks:[],citations:[],pendingCode:0};
    const copy=reply.cloneNode(true);
    all(panelSel,copy).forEach(n=>n.remove());
    const rich=richReply(reply);
    // Keep preceding code blocks identifiable while checking adjacent headers.
    all('pre',copy).reverse().forEach(n=>{
        const header=codeHeader(n,copy);
        if(header)header.remove();
        all('button,[role=button]',n).forEach(b=>b.remove());
        const code=all('code',n).filter(c=>!n.contains(c.parentElement.closest('code')));
        const body=code.length?code.map(c=>c.textContent).join(''):n.textContent;
        n.replaceWith('\n'+body.replace(plainHeader,'')+'\n');
    });
    all('br',copy).forEach(n=>n.replaceWith('\n'));
    const blocks='p,li,tr,h1,h2,h3,h4,h5,h6';
    all(blocks,copy).reverse().forEach(n=>{
        if(!n.textContent.endsWith('\n'))n.append('\n');
        if(n.matches('li:first-child') && n.parentElement.closest('li')){
            const list=n.parentElement;
            const prev=list.previousSibling;
            if(prev && prev.textContent && !prev.textContent.endsWith('\n'))list.before('\n');
        }
    });
    return {text:copy.textContent.replace(plainHeader,'').trim(),toolText,activityHash,activityLen,links,...counts,limit,security,blocked,refused,truncated,busy,progress:progress.length,...rich};
}

const promptText=s=>s.replace(/[\s\u200B-\u200D\u2060\uFEFF\u00A0]/g,'');
const lexicalText=s=>promptText(s
    .replace(/^[ \t]*(?:(?:#{1,6}|[-*+]|\d+[.．])[ \t]+|[>・][ \t]*)/gm,'')
    .replace(/\[([^\]\r\n]+)\]\([^\r\n)]*\)/g,'$1')
    .replace(/(?<![\p{L}\p{N}_*~\x60])(\*\*|__|~~|\x60|\*|_)(?=\S)([^\r\n]*?\S)\1(?![\p{L}\p{N}_*~\x60])/gu,'$2'));
function promptBody(remote) {
    const attachments=inlineAttachments(remote);
    if(!editor.querySelector(attachments))return editor.innerText;
    function read(node){
        if(node.nodeType===Node.TEXT_NODE)return node.data;
        if(node.nodeType!==Node.ELEMENT_NODE||node.matches(attachments)||!visible(node))return '';
        if(node.tagName==='BR')return '\n';
        const text=node.querySelector(attachments)?Array.from(node.childNodes,read).join(''):node.innerText;
        return getComputedStyle(node).display==='block'?text+'\n':text;
    }
    return Array.from(editor.childNodes,read).join('');
}
const inputLength=()=>editor?promptText(promptBody()).length:-1;

function sendButton(status={}) {
    const exclude=/stop|cancel|停止|キャンセル|regenerate|再生成|attach|添付|upload|microphone|\bmic\b|micButton|voice|ボイス|音声|マイク|new chat|新しいチャット|clear|クリア|close|閉じる|search|検索|library|ライブラリ|file|ファイル|mail|メール|contact|連絡先|meeting|会議|delete|削除|feedback|フィードバック|モデル|model|plus|[+＋]|share|共有|teams|outlook/i;
    const box=composer.getBoundingClientRect();
    const skip=[outsideModelSel,dialogSel,chipSel,modelPopupSel,'[aria-haspopup]'].join(',');
    let best=null,score=0,icon=null,distance=Infinity;
    for(const b of buttons){
        if(!b.matches('button,[role=button]')||b.contains(editor)||models.includes(b)||
           !composer.contains(b)||b.closest(skip)||
           b.querySelector('.fai-SendButton__stopBackground,[class*="stop" i],[data-testid*="stop" i],[aria-label*="stop" i],[aria-label*="\u505c\u6b62"]'))continue;
        const name=label(b);
        if(exclude.test([name,b.title,b.innerText,b.dataset.testid,b.id,b.className].join(' ')))continue;
        let rank=0;
        if(b.matches('.fai-SendButton,button[data-testid*="send" i]'))rank=3;
        else if(/^(送信|メッセージを送信|送信する|send|send message|submit)$/i.test(name))rank=2;
        else if(/送信|\bsend\b/i.test(name)||b.matches('button[type=submit]'))rank=1;
        const r=b.getBoundingClientRect();
        if(b.disabled||b.matches(':disabled')||b.closest(disabledModelSel)||!(r.width>0&&r.height>0)){
            if(rank)status.pending=true;
            continue;
        }
        if(rank){
            if(rank>score){best=b;score=rank;}
        }else if(!name&&!b.hasAttribute('aria-labelledby')&&b.querySelector('svg,img,i,[role=img]')){
            if(r.left+r.right<box.left+box.right||r.top+r.bottom<box.top+box.bottom)continue;
            const gap=Math.hypot(box.right-r.right,box.bottom-r.bottom);
            if(gap<distance){icon=b;distance=gap;}
        }
    }
    return best||icon;
}

function sendState() {
    const busy=all(busySel+',button,[role=button]').some(n=>visible(n)&&
        !n.closest(chipSel+',nav,aside,[role=navigation],'+dialogSel)&&
        (n.matches(busySel)||/^(停止|生成を停止|応答を停止|Stop|Stop generating|Stop responding)$/i.test(label(n))));
    return {users:all(userSel).length,busy,len:inputLength()};
}
