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
    if(primary&&visible(primary))return primary.innerText.trim();
    return item.innerText.trim().split('\n')[0]||item.getAttribute('aria-label')?.trim();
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
    if(modelLimit(item.innerText))result.state='limited';
    else if(item.closest(disabledModelSel)){
        result.state='unavailable';
        result.reason='model_disabled';
    }
    else {
        stampSelectedIfLabelOnly(model,name);
        item.click();
        if(confirmNow&&selectedModel(name))result.state='ready';
    }
    if(result.state!=='waiting'&&model.getAttribute('aria-expanded')==='true')model.click();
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
async function recoverModel(data){
    if(data.selected&&data.selected!=='Auto'&&visibleBanners().some(n=>
        n.dataset.copilotBridgeStale!==n.innerText&&modelLimit(n.innerText))){
        return {state:'model',modelError:'limited',...inputDiag(data.selected,false,'limited')};
    }
    const r=await selectModel(data.selected||'Auto',false,data.modelPoll,data.modelElapsedMs,false,
        data.modelPrevMs,data.implicit,data.agent,data.attachCount);
    const step=r.step||(r.state==='ready'?'waiting':r.state);
    return {state:'model',modelError:r.state,modelReason:r.reason,...inputDiag(data.selected,data.implicit,step)};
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
function modelLimit(text) {
    const message=text.replace(/\s+/g,' ').replace(/usage limits?\s+apply|利用上限が適用されます/gi,'');
    return /利用上限|上限に達し|usage limit|limit reached|out of messages|(?:今週|今日|本日)の[^。]*アクセスを使用しました|アクセスを使い切りました|現在[、,]?\s*(?:Auto|オート|自動)\s*を使用しています|used your\b[^\n]*?\baccess|switched to Auto/i.test(message);
}

// 日次の上限は、返答の代わりに短い知らせの吹き出しだけが届く。
// 上限の話題を扱う本物の返答と混ざらないよう、決まった二文だけの短い吹き出しに限る。
// 吹き出しの文字には、前に「Copilot said:」、後ろに「フィードバックの共有」などの部品名が付く。
function limitReply(n) {
    const text=n.innerText.replace(/\s+/g,' ').trim();
    return text.length<240&&/^(?:Copilot[^。]{0,20}? )?(?:今週|今日|本日)の[^。]*モデルへの[^。]*アクセスを使用しました。\s*別の[^。]*モデルを選択するか[^。]*。[^。]{0,40}$/.test(text);
}

function visibleBanners() {
    return all('[role=alert],[role=status],[data-testid*="banner" i]').filter(n=>visible(n)&&!n.closest(bubble)&&!n.querySelector(bubble));
}

function markStaleBanners() {
    for(const n of visibleBanners()){
        if(modelLimit(n.innerText))n.dataset.copilotBridgeStale=n.innerText;
    }
    return true;
}

function latest() {
    const user=all(userSel).at(-1);
    const after=n=>user&&!!(user.compareDocumentPosition(n)&Node.DOCUMENT_POSITION_FOLLOWING);
    const banners=visibleBanners();
    const limit=banners.some(n=>n.dataset.copilotBridgeStale!==n.innerText&&modelLimit(n.innerText))||
        all('[role=article]').some(n=>after(n)&&visible(n)&&limitReply(n));
    const security=banners.some(n=>/セキュリティ確認|security check/i.test(n.innerText));
    const blocked=banners.some(n=>/混雑|high demand/i.test(n.innerText));
    const refused=banners.some(n=>after(n)&&/policy violation|cannot assist|cannot help|ポリシー違反|対応できません/i.test(label(n)));
    const truncated=banners.some(n=>after(n)&&/応答が中断|response was interrupted/i.test(label(n)))||
        buttons.some(n=>after(n)&&!n.closest(bubble)&&/^(生成を続ける|続けて生成|continue generating)$/i.test(label(n)));
    const nodes=all(answerSel).filter(n=>after(n)&&!n.closest(panelSel)&&visible(n));
    const reply=nodes.filter(n=>!nodes.some(o=>o!==n&&o.contains(n))).at(-1);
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
    if(!reply)return {text:'',toolText,activityHash,activityLen,links,limit,security,blocked,refused,truncated,busy,progress:progress.length};
    const copy=reply.cloneNode(true);
    all(panelSel,copy).forEach(n=>n.remove());
    const plainHeader=/^\s*Plain Text(?=\s|コピー|Copy|1|$)\s*(?:(?:コピー|Copy)\s*)?(?:1(?!\d)\s*)?/i;
    const toolbar=/^(?:Plain Text|テキスト|Text|JSON|Python|PowerShell|Bash|Shell|Copy|コピー)(?:\s*(?:Copy|コピー))?(?:\s*1)?$/i;
    // Keep preceding code blocks identifiable while checking adjacent headers.
    all('pre',copy).reverse().forEach(n=>{
        for(let block=n;block!==copy;block=block.parentElement){
            let header=block.previousSibling;
            while(header && header.nodeType===3 && !header.textContent.trim())header=header.previousSibling;
            if(!header)continue;
            if(header.nodeType===1 && !header.matches('pre,code,p,li') && !header.querySelector('pre,p,li') &&
                (header.matches('button,[role=button]') || header.querySelector('button,[role=button]') ||
                 toolbar.test(header.textContent.trim())))header.remove();
            break;
        }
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
    return {text:copy.textContent.replace(plainHeader,'').trim(),toolText,activityHash,activityLen,links,limit,security,blocked,refused,truncated,busy,progress:progress.length};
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
