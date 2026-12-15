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

function findComposer() {
    if(!editor)return;
    const forbidden='nav,aside,[role=navigation],'+dialogSel+','+userSel+','+answerSel;
    const editable='[contenteditable]:not([contenteditable=false i])';
    let scope=editor.parentElement,candidate,limit=12;
    for(let depth=1;scope&&depth<=limit;depth++,scope=scope.parentElement){
        if(scope.matches('body,html,main,[role=main],'+forbidden+','+editable)||
           scope.querySelector(forbidden)||all(editable,scope).some(n=>n!==editor))break;
        const triggers=attachmentTriggers(scope).length;
        if(candidate&&triggers>=2)break;
        if(scope.querySelector('.fx-AttachmentList,'+chipSel))return scope;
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
const modelFamilyRx=/^(?:GPT|Claude|Opus|Sonnet|Think Deeper)\b/i;
const modelValueRx=/^(Auto|自動)(?:$|\s*[(（,:：、–—-]|\s+(?:model\b|モデル|recommended\b|推奨))/i;
const autoNameRx=/^(Auto|自動)(\s|$)/i;
const skipModelRx=/添付|attach|ファイル|file|upload|アップロード|plugin|プラグイン|新しいチャット|new chat|履歴|history|サイドバー|sidebar|ナビゲーション|navigation|アカウント|account|プロフィール|profile|設定|settings|共有|share|auto[- ]?(fill|save|translate|correct|play)|自動(入力|保存|翻訳|再生|修正)/i;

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

function modelCandidates() {
    const eligible=n=>n instanceof HTMLElement&&visible(n)&&!n.closest(outsideModelSel+','+modelPopupSel);
    const fixed=all('#gptModeSwitcher,[data-testid="model-switcher"]').filter(eligible);
    if(fixed.length)return fixed;
    const named=[],shown=[];
    for(const n of all(':is(button:not([role]),[role=button])[aria-haspopup],[role=combobox]')){
        if(!eligible(n))continue;
        if(!n.matches('[role=combobox]')&&!['menu','listbox','true'].includes(n.getAttribute('aria-haspopup')))continue;
        const aria=(n.getAttribute('aria-label')||'').trim();
        const text=modelText(n).replace(/\s+/g,' ');
        if(skipModelRx.test(aria+' '+text+' '+n.title))continue;
        if(modelNameRx.test(aria))named.push(n);
        else if([text,aria].some(value=>value.length<=40&&(modelNameRx.test(value)||modelFamilyRx.test(value)||modelValueRx.test(value)))){
            if(aria&&!modelValueRx.test(aria)&&!modelFamilyRx.test(aria))continue;
            shown.push(n);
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

const models=nearestModels(modelCandidates());
const model=models.length===1?models[0]:null;
function auto() {
    if(!model)return false;
    const name=model.getAttribute('aria-label')||model.title;
    return /\bAuto\b|自動/i.test(name+' '+modelText(model));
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

function selectedModel(name) {
    return !name||name==='Auto'?auto()||noSwitcher():!!model&&modelText(model).trim()===name;
}

function retryModelMenu(poll,elapsedMs,previousMs) {
    return poll%30===0||Math.floor(elapsedMs/1500)>Math.floor(previousMs/1500);
}

function selectModel(name,scan,poll,elapsedMs=0,force=false,previousMs=0) {
    const result={state:'waiting',names:[]};
    if(!scan&&name==='Auto')return {state:ensureAuto(poll,elapsedMs,previousMs),names:[]};
    if(scan&&!force&&name==='Auto'&&(poll>=60||elapsedMs>=3000)&&selectedModel('Auto')){
        if(model&&model.getAttribute('aria-expanded')==='true')model.click();
        return {state:'ready',names:['Auto'],skip:true};
    }
    if(!model||model.closest(disabledModelSel))return result;
    const menus=modelMenus();
    if(!menus.length){
        if(!scan&&selectedModel(name))result.state='ready';
        else if(model.getAttribute('aria-expanded')!=='true'&&retryModelMenu(poll,elapsedMs,previousMs))model.click();
        return result;
    }
    if(menus.length!==1)return result;
    const items=modelEntries(menus[0]);
    if(!items.length||scan&&!(poll>=30||elapsedMs>=1500))return result;
    const groups=items.filter(isModelGroup);
    const leaves=items.filter(n=>!isModelGroup(n));
    if(!scan&&chooseModel(leaves,name,result))return result;
    if(groups.length)return visitModelGroups(groups,leaves,name,scan,result);
    if(scan)finishModelScan(result,leaves.map(modelValue).filter(Boolean),leaves,name);
    return result;
}

function finishModelScan(result,names,leaves,name) {
    result.names=[...new Set(names)];
    if(selectedModel(name)){model.click();result.state='ready';}
    else chooseModel(leaves,name,result);
}

const isModelGroup=n=>n.matches('[aria-haspopup]:not([aria-haspopup=false])')||
    /^(?:その他(?:のモデル)?|More(?:\s+models)?)[.…]*$/i.test(modelItemName(n));
const modelValue=n=>autoNameRx.test(modelItemName(n))?'Auto':modelItemName(n);
const modelEntries=menu=>all(modelItemSel,menu).filter(n=>visible(n)&&!n.closest(outsideModelSel)&&n.closest(modelMenuSel)===menu);

function chooseModel(items,name,result) {
    const choices=items.filter(n=>modelValue(n)===name);
    if(choices.length!==1)return false;
    const item=choices[0];
    if(modelLimit(item.innerText))result.state='limited';
    else if(item.closest(disabledModelSel))result.state='unavailable';
    else item.click();
    if(result.state!=='waiting')model.click();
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

async function visitModelGroups(groups,leaves,name,scan,result) {
    const names=leaves.map(modelValue).filter(Boolean);
    const deadline=performance.now()+6000;
    const pending=groups.reverse();
    const visited=new Set();
    while(pending.length&&performance.now()<deadline){
        const group=pending.pop();
        if(visited.has(group)||group.closest(disabledModelSel)||!visible(group))continue;
        visited.add(group);
        const items=await openModelGroup(group,deadline);
        const options=items.filter(n=>!isModelGroup(n));
        if(!scan&&chooseModel(options,name,result))return result;
        if(scan)names.push(...options.map(modelValue).filter(Boolean));
        pending.push(...items.filter(isModelGroup).reverse());
    }
    if(scan)finishModelScan(result,names,leaves,name);
    else{
        model.click();
        result.state='unavailable';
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

function ensureAuto(poll=0,elapsedMs=0,previousMs=0) {
    if(!model)return models.length?'ambiguous':(noSwitcher()&&(poll>=60||elapsedMs>=3000)?'ready':'missing');
    if(auto())return 'ready';
    if(model.closest(disabledModelSel))return 'waiting';
    const menus=modelMenus();
    if(!menus.length){
        if(model.getAttribute('aria-expanded')==='true'&&!retryModelMenu(poll,elapsedMs,previousMs))return 'waiting';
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
    if(choices.length!==1)return 'waiting';
    choices[0].click();
    return 'selecting';
}

const uploadSel='[role=menuitem],[role=menuitemradio],[role=option]';
function attachmentTriggers(scope) {
    const candidates=buttons.filter(n=>scope&&scope.contains(n)&&n.matches('button,[role=button]')&&
        !n.closest(chipSel+','+dialogSel)&&!/削除|remove|delete|dismiss|送信|send|停止|stop/i.test(label(n)));
    const fixed=candidates.filter(n=>/^PlusMenuButton(Loading)?$/i.test(n.dataset.testid));
    return fixed.length?fixed:candidates.filter(n=>/添付|attach|ファイルを追加|コンテンツを追加|add content|ソースの追加|add sources?|アップロード|upload/i.test(label(n)));
}

function plusButton() {
    const matches=attachmentTriggers(composer);
    if(matches.length!==1)return {state:'missing'};
    const node=matches[0];
    const loading=node.closest('[disabled],[aria-disabled=true],[aria-busy=true],[data-disabled=true]')||
        /loading|読み?込み?中/i.test(node.dataset.testid+' '+label(node));
    return {node,state:loading?'loading':'ready'};
}

function uploadItem() {
    const local=[],generic=[];
    for(const item of all(uploadSel)){
        if(!visible(item)||item.closest(dialogSel+', [disabled],[aria-disabled=true],[data-disabled=true],[inert],[aria-hidden=true]')||
            item.hasAttribute('aria-haspopup')||item.hasAttribute('data-copilot-bridge-visible'))continue;
        const names=[label(item),item.title,item.innerText.trim()];
        if(/OneDrive|SharePoint|クラウド|cloud|最近|recent|Teams|Loop|Outlook/i.test(names.join(' ')))continue;
        if(names.some(s=>/デバイスからアップロード|upload from (this )?(device|computer)\b|コンピューターからアップロード/i.test(s)))local.push(item);
        else if(names.some(s=>/^(ファイルのアップロード|ファイルをアップロード|アップロード|upload)$/i.test(s)))generic.push(item);
    }
    const choices=local.length?local:generic;
    return choices.length===1?choices[0]:null;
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

function matchesChip(chip,expected,single) {
    const elements=[chip,...all('*',chip)];
    const texts=elements.filter(el=>!el.children.length&&el.innerText).map(el=>attachmentName(el.innerText));
    const excelType=/^(excel|microsoft excel (ワークシート|worksheet))$/;
    const excel=texts.some(s=>excelType.test(s));
    const csv=texts.includes('csv');
    const base=expected.replace(/\.[^.]+$/,'');
    return elements.some(el=>[el.title,el.getAttribute('aria-label'),el.innerText].some((value,index)=>{
        if(!value)return false;
        const name=attachmentName(value);
        if(name===expected)return true;
        if(index<2&&(name.replace(/\s*(の削除|を削除する|を削除)$/,'')===expected||
           name.replace(/^(remove|delete|dismiss)\s*:?\s+/,'')===expected||
           name.replace(/^(remove|delete|dismiss)(\s+(attachment|file))?\s*:?\s+/,'')===expected))return true;
        if(!name||name!==base)return false;
        // A separate type label alone must not satisfy a filename such as Excel.xlsx.
        if(texts.length>1&&(excelType.test(name)||name==='csv')&&texts.filter(s=>s===name).length===1)return false;
        return single||(excel&&expected.endsWith('.xlsx'))||(csv&&expected.endsWith('.csv'));
    }));
}

function tray(names,remote,confirmed,individual) {
    if(!composer)return 'waiting';
    const chips=all(chipSel,composer).filter(visible);
    if(composer.querySelector('[data-error=true]')||[...chips,...all('[role=alert]').filter(n=>visible(n)&&!n.closest(bubble))].some(n=>/upload failed|failed to upload|アップロードに失敗|添付できません/i.test(label(n))))return 'failed';
    if(all(busySel,composer).some(visible))return 'waiting';
    const remaining=chips.slice();
    const matched=names.map(()=>false);
    // Reserve named entities before assigning anonymous links.
    for(const index of names.keys()){
        if(!names[index])continue;
        const expected=attachmentName(names[index]);
        const entity=remote&&individual&&index===names.length-1;
        const i=remaining.findIndex(n=>(!entity||n.matches('.fai-ChatInputEntity'))&&matchesChip(n,expected,names.length===1));
        if(i<0)continue;
        remaining.splice(i,1);
        matched[index]=true;
    }
    for(const index of names.keys()){
        if(names[index])continue;
        const i=remaining.findIndex(n=>n.matches('.fai-ChatInputEntity'));
        if(i<0)break;
        remaining.splice(i,1);
        matched[index]=true;
    }
    if(remote&&individual&&!matched.at(-1))return 'waiting';
    if(names.length<=3)return matched.every(Boolean)?'done':'waiting';
    const required=names.length-(individual?1:0);
    if(confirmed.length!==required||!confirmed.every((name,i)=>name===names[i]))return 'waiting';
    const overflow=all('button,span,[role=button]',composer).some(n=>visible(n)&&label(n)==='+'+(names.length-3));
    if(individual&&matched.at(-1))return 'done';
    return matched.every(Boolean)||overflow&&matched.filter(Boolean).length>=3?'done':'waiting';
}
function modelLimit(text) {
    const message=text.replace(/\s+/g,' ').replace(/usage limits?\s+apply|利用上限が適用されます/gi,'');
    return /利用上限|上限に達し|usage limit|limit reached|out of messages|今週の[^。]*アクセスを使用しました|アクセスを使い切りました|現在[、,]?\s*Auto\s*を使用しています|used your\b[^\n]*?\baccess|switched to Auto/i.test(message);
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
    const limit=banners.some(n=>n.dataset.copilotBridgeStale!==n.innerText&&modelLimit(n.innerText));
    const security=banners.some(n=>/セキュリティ確認|security check/i.test(n.innerText));
    const blocked=banners.some(n=>/混雑|high demand/i.test(n.innerText));
    const refused=banners.some(n=>after(n)&&/policy violation|cannot assist|cannot help|ポリシー違反|対応できません/i.test(label(n)));
    const truncated=banners.some(n=>after(n)&&/応答が中断|response was interrupted/i.test(label(n)))||
        buttons.some(n=>after(n)&&!n.closest(bubble)&&/^(生成を続ける|続けて生成|continue generating)$/i.test(label(n)));
    const nodes=all(answerSel).filter(n=>after(n)&&!n.closest(panelSel)&&visible(n));
    const reply=nodes.filter(n=>!nodes.some(o=>o!==n&&o.contains(n))).at(-1);
    const toolText=all(panelSel).filter(n=>(after(n)||(reply&&reply.contains(n)))&&!n.parentElement.closest(panelSel))
        .flatMap(panel=>all('pre,code',panel).filter(n=>!n.parentElement.closest('pre,code')))
        .map(n=>{
            const code=all('code',n);
            return code.length?code.map(c=>c.textContent).join(''):n.textContent;
        }).join('\n');
    const progress=all(panelSel+',[role=status],summary,span').filter(n=>after(n)&&visible(n)&&!n.closest(userSel+','+answerSel)&&
        (/推論しています|Thinking\.\.\.|Reasoning\.\.\./i.test(n.innerText)||(/コーディングと実行|Coding and executing/i.test(n.innerText)&&n.closest('[role=status],[aria-busy=true]')))&&n.innerText.length<120);
    const busy=all(busySel+',button').some(n=>after(n)&&visible(n)&&(n.matches(busySel)||/^(停止|生成を停止|応答を停止|Stop|Stop generating|Stop responding)$/i.test(label(n))));
    const links=reply?all('a[href]',reply).filter(n=>!n.closest(panelSel)&&(/^(sandbox:\/mnt\/data\/|https:\/\/asyncgw\.teams\.microsoft\.com\/v1\/objects\/)/i.test(n.href)||n.href.startsWith('blob:'+location.origin+'/')||(/^https:\/\/(?:[a-z0-9-]+\.sharepoint\.com|1drv\.ms|onedrive\.live\.com)\//i.test(n.href)&&!/:f:|%3af%3a/i.test(n.pathname)))):[];
    if(!reply)return {text:'',toolText,links,limit,security,blocked,refused,truncated,busy,progress:progress.length};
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
    return {text:copy.textContent.replace(plainHeader,'').trim(),toolText,links,limit,security,blocked,refused,truncated,busy,progress:progress.length};
}

const promptText=s=>s.replace(/[\s\u200B-\u200D\u2060\uFEFF\u00A0]/g,'');
const lexicalText=s=>promptText(s
    .replace(/^[ \t]*(?:(?:#{1,6}|[-*+]|\d+[.．])[ \t]+|[>・][ \t]*)/gm,'')
    .replace(/\[([^\]\r\n]+)\]\([^\r\n)]*\)/g,'$1')
    .replace(/(?<![\p{L}\p{N}_*~\x60])(\*\*|__|~~|\x60|\*|_)(?=\S)([^\r\n]*?\S)\1(?![\p{L}\p{N}_*~\x60])/gu,'$2'));
const inputLength=()=>editor?promptText(editor.innerText).length:-1;

function sendButton() {
    const exclude=/stop|cancel|停止|キャンセル|regenerate|再生成|attach|添付|upload|microphone|\bmic\b|micButton|voice|ボイス|音声|マイク|new chat|新しいチャット|clear|クリア|close|閉じる|search|検索|library|ライブラリ|file|ファイル|mail|メール|contact|連絡先|meeting|会議|delete|削除|feedback|フィードバック|モデル|model|plus|[+＋]|share|共有|teams|outlook/i;
    const box=composer.getBoundingClientRect();
    const skip=[disabledModelSel,outsideModelSel,dialogSel,chipSel,modelPopupSel,'[aria-haspopup]'].join(',');
    let best=null,score=0,icon=null,distance=Infinity;
    for(const b of buttons){
        if(!b.matches('button,[role=button]')||b.contains(editor)||models.includes(b)||
           b.closest(skip))continue;
        const name=label(b);
        if(exclude.test([name,b.title,b.innerText,b.dataset.testid,b.id,b.className].join(' ')))continue;
        const local=composer.contains(b);
        let rank=0;
        if(local&&b.matches('.fai-SendButton,button[data-testid*="send" i]'))rank=3;
        else if(/^(送信|メッセージを送信|送信する|send|send message|submit)$/i.test(name))rank=2;
        else if(/送信|\bsend\b/i.test(name)||(local&&b.matches('button[type=submit]')))rank=1;
        if(rank){
            if(local)rank+=3;
            if(rank>score){best=b;score=rank;}
        }else if(local&&!name&&!b.hasAttribute('aria-labelledby')&&b.querySelector('svg,img,i,[role=img]')){
            const r=b.getBoundingClientRect();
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
