const $=(id)=>document.getElementById(id);
const config=window.TRIO_CONFIG||{};
const SUITS=[["♠","black"],["♥","red"],["♦","red"],["♣","black"]];
const RANKS=[2,3,4,5,6,7,8,9,10,"J","Q","K","A"];

const storage={
  get(key,fallback){try{return JSON.parse(localStorage.getItem(key))??fallback}catch{return fallback}},
  set(key,value){try{localStorage.setItem(key,JSON.stringify(value))}catch{}}
};

const state={
  sb:null,
  lobby:null,
  roomChannel:null,
  mode:"local",
  session:null,
  profile:{id:"",name:"Guest",email:"",elo:1200,wins:0,games:0,shards:75,owned:["name-default"],equipped:{name:"name-default",badge:"",back:""}},
  room:null,
  rooms:new Map(),
  authMode:"login",
  livekitRoom:null,
  livekitModule:null,
  localStream:null,
  peers:new Map(),
  three:null
};

state.profile.id=storage.get("trio-session-id",crypto.randomUUID());
storage.set("trio-session-id",state.profile.id);

const escapeHtml=(value)=>String(value).replace(/[&<>"']/g,(char)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
const toast=(message)=>{
  const node=document.createElement("div");
  node.className="toast";
  node.textContent=message;
  $("toastRegion").append(node);
  setTimeout(()=>node.remove(),2600);
};

function setConnection(label,kind=""){
  const badge=$("connectionBadge");
  badge.className=`connection-badge ${kind}`;
  badge.querySelector("span").textContent=label;
}

function diagnosticError(prefix,error){
  const code=error?.code?` [${error.code}]`:"";
  const details=[error?.message||error?.toString?.()||"Unknown error",error?.hint?`Hint: ${error.hint}`:"",error?.details?`Details: ${error.details}`:""].filter(Boolean).join("\n");
  return `${prefix}${code}: ${details}`;
}

function isConfigured(){
  return Boolean(config.url&&config.anonKey&&/^https?:\/\//.test(config.url));
}

async function bootSupabase(){
  if(!isConfigured()){
    setConnection("Unranked fallback","error");
    $("authMessage").textContent="Ranked login unavailable: public Supabase configuration is missing.";
    return false;
  }
  try{
    const {createClient}=await import("https://esm.sh/@supabase/supabase-js@2");
    state.sb=createClient(config.url,config.anonKey,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    const {data,error}=await state.sb.auth.getSession();
    if(error)throw error;
    state.session=data.session;
    if(state.session){
      await hydrateAuthenticatedUser(state.session.user);
    }else{
      $("authDialog").showModal();
    }
    state.sb.auth.onAuthStateChange(async(event,session)=>{
      state.session=session;
      if(session){
        await hydrateAuthenticatedUser(session.user);
      }else if(event==="SIGNED_OUT"){
        $("authDialog").showModal();
      }
    });
    await bootLobby();
    setConnection("Supabase live","online");
    state.mode="supabase";
    await loadLeaderboard();
    return true;
  }catch(error){
    setConnection("Supabase error","error");
    $("authMessage").textContent=diagnosticError("Supabase initialization failed",error);
    console.error(error);
    return false;
  }
}

async function hydrateAuthenticatedUser(user){
  state.profile.id=user.id;
  state.profile.email=user.email||"";
  state.profile.name=user.user_metadata?.callsign||state.profile.name;
  $("authDialog").close();
  renderIdentity();
  const {data,error}=await state.sb.from("trio_profiles").select("callsign,elo,wins,games_played,shards,owned_cosmetics,equipped_name,equipped_badge,equipped_back,accuracy,best_combo").eq("id",user.id).maybeSingle();
  if(error){
    $("authMessage").textContent=diagnosticError("Profile read failed",error);
    return;
  }
  if(data){
    applyProfile(data);
  }else{
    const callsign=user.user_metadata?.callsign||`Player_${user.id.slice(0,8)}`;
    const {data:inserted,error:insertError}=await state.sb.from("trio_profiles").insert({id:user.id,callsign}).select().single();
    if(insertError){
      $("authMessage").textContent=diagnosticError("Profile create failed",insertError);
    }else{
      applyProfile(inserted);
    }
  }
}

function applyProfile(row){
  state.profile.name=row.callsign||state.profile.name;
  state.profile.elo=row.elo??1200;
  state.profile.wins=row.wins??0;
  state.profile.games=row.games_played??0;
  state.profile.shards=row.shards??75;
  state.profile.owned=row.owned_cosmetics||["name-default"];
  state.profile.equipped={
    name:row.equipped_name||"name-default",
    badge:row.equipped_badge||"",
    back:row.equipped_back||""
  };
  renderIdentity();
  renderShop();
  renderProfile();
}

function renderIdentity(){
  $("topCallsign").textContent=state.profile.name;
  $("topAvatar").textContent=(state.profile.name||"G")[0].toUpperCase();
  $("shardBalance").textContent=state.profile.shards;
}

async function bootLobby(){
  if(!state.sb)return;
  state.lobby=state.sb.channel("trio:lobby",{config:{presence:{key:state.profile.id}}});
  state.lobby.on("presence",{event:"sync"},syncLobbyPresence);
  state.lobby.subscribe((status)=>{
    if(status==="SUBSCRIBED"){
      state.lobby.track({roomId:null,name:state.profile.name,status:"LOBBY"});
    }
  });
}

function syncLobbyPresence(){
  if(!state.lobby)return;
  const rooms=new Map();
  Object.values(state.lobby.presenceState()).flat().forEach((presence)=>{
    if(!presence.roomId)return;
    const room=rooms.get(presence.roomId)||{roomId:presence.roomId,name:presence.name||"Table",host:presence.host||"Host",count:0,maxSeats:presence.maxSeats||6,isPrivate:Boolean(presence.isPrivate),status:presence.status||"WAITING"};
    room.count++;
    rooms.set(presence.roomId,room);
  });
  state.rooms=rooms;
  renderRooms();
}

async function loadLeaderboard(){
  if(!state.sb)return;
  const {data,error}=await state.sb.from("trio_profiles").select("id,callsign,elo,wins,games_played").order("elo",{ascending:false}).limit(10);
  if(error){
    $("activityFeed").textContent=diagnosticError("Leaderboard read failed",error);
    return;
  }
  renderLeaderboard(data||[]);
}

function renderLeaderboard(rows){
  const fallback=[
    {callsign:"Cipher",elo:1480,wins:81},
    {callsign:"Nova",elo:1432,wins:76},
    {callsign:"Null",elo:1398,wins:69},
  ];
  const all=(rows&&rows.length?rows:fallback).sort((a,b)=>b.elo-a.elo);
  $("leaderboard").innerHTML=all.map((row,index)=>`
    <div class="leaderboard-row">
      <span class="place">${index+1}</span>
      <strong>${escapeHtml(row.callsign||"Player")}</strong>
      <strong>${row.elo}</strong>
    </div>
  `).join("");
}

function renderRooms(){
  const search=$("roomSearch").value.trim().toLowerCase();
  const filter=$("roomFilter").value;
  const rooms=[...state.rooms.values()].filter((room)=>{
    const searchable=`${room.name} ${room.roomId} ${room.host}`.toLowerCase();
    if(search&&!searchable.includes(search))return false;
    if(filter==="PUBLIC"&&room.isPrivate)return false;
    if(filter==="PRIVATE"&&!room.isPrivate)return false;
    if(filter==="WAITING"&&room.status!=="WAITING")return false;
    if(filter==="IN_PROGRESS"&&room.status!=="IN_PROGRESS")return false;
    return true;
  });
  if(!rooms.length){
    $("roomList").innerHTML='<div class="empty-state">No tables match this view. Host one or adjust the filters.</div>';
    return;
  }
  $("roomList").innerHTML=rooms.map((room)=>{
    const status=(room.status||"WAITING").toLowerCase().replace("_","-");
    const full=room.count>=room.maxSeats;
    return `
      <article class="room-row panel">
        <div class="room-name"><strong>${escapeHtml(room.name)}</strong><small>#${escapeHtml(room.roomId)} · Host ${escapeHtml(room.host)}</small></div>
        <span class="room-privacy">${room.isPrivate?"Private":"Public"}</span>
        <span class="room-seats">${room.count}/${room.maxSeats}</span>
        <span class="status-badge ${full?"full":status}">${full?"FULL":escapeHtml(room.status||"WAITING")}</span>
        <button class="button" data-room="${escapeHtml(room.roomId)}" ${full||room.status==="IN_PROGRESS"?"disabled":""}>Join</button>
      </article>`;
  }).join("");
  $("roomList").querySelectorAll("[data-room]").forEach((button)=>{
    button.addEventListener("click",()=>joinRoom(button.dataset.room));
  });
}

async function submitAuth(event){
  event.preventDefault();
  const email=$("authEmail").value.trim().toLowerCase();
  const password=$("authPassword").value;
  const callsign=$("authCallsign").value.trim();
  if(!email||password.length<8){
    $("authMessage").textContent="Email and a password of at least 8 characters are required.";
    return;
  }
  if(!state.sb){
    $("authMessage").textContent="Ranked login unavailable: Supabase is not configured.";
    return;
  }
  const result=state.authMode==="signup"
    ?await state.sb.auth.signUp({email,password,options:{data:{callsign:callsign||`Player_${email.slice(0,6)}`}}})
    :await state.sb.auth.signInWithPassword({email,password});
  if(result.error){
    $("authMessage").textContent=diagnosticError("Authentication failed",result.error);
    return;
  }
  if(state.authMode==="signup"&&!result.data.session){
    $("authMessage").textContent="Account created. Complete any configured email confirmation, then log in.";
    return;
  }
  await hydrateAuthenticatedUser(result.data.session.user);
}

function setAuthMode(mode){
  state.authMode=mode;
  $("loginTab").classList.toggle("active",mode==="login");
  $("signupTab").classList.toggle("active",mode==="signup");
  $("authSubmit").textContent=mode==="login"?"Log in":"Create account";
  $("callsignField").classList.toggle("is-hidden",mode==="login");
  $("authMessage").textContent="";
}

function mulberry32(seedText){
  let h=2166136261>>>0;
  for(let i=0;i<seedText.length;i++)h=Math.imul(h^seedText.charCodeAt(i),16777619);
  let seed=h>>>0;
  return ()=>{
    seed|=0;seed=(seed+0x6D2B79F5)|0;
    let value=Math.imul(seed^(seed>>>15),1|seed);
    value=(value+Math.imul(value^(value>>>7),61|value))^value;
    return((value^(value>>>14))>>>0)/4294967296;
  };
}

function makeSeededDeck(seed){
  const random=mulberry32(seed),deck=[];
  SUITS.forEach(([suit])=>RANKS.forEach((rank)=>deck.push({rank,suit})));
  for(let i=deck.length-1;i>0;i--){
    const j=Math.floor(random()*(i+1));
    [deck[i],deck[j]]=[deck[j],deck[i]];
  }
  return deck;
}

function evaluate(cards){
  const ranks=cards.map((card)=>card.rank);
  const counts={};
  ranks.forEach((rank)=>counts[rank]=(counts[rank]||0)+1);
  const canceled=new Set(Object.entries(counts).filter(([,count])=>count>=2).map(([rank])=>{
    return RANKS.includes(Number(rank))?Number(rank):rank;
  }));
  const numeric=ranks.filter((rank)=>typeof rank==="number");
  const sorted=[...numeric].sort((a,b)=>a-b);
  const sequence=numeric.length===3&&numeric.every((rank)=>rank>=2&&rank<=10)&&sorted[1]===sorted[0]+1&&sorted[2]===sorted[1]+1;
  let score=0;
  cards.forEach((card)=>{if(!canceled.has(card.rank))score+=typeof card.rank==="number"?card.rank:10});
  return{sequence,score,canceled};
}

function randomCode(){
  return(Math.random().toString(36).slice(2,7).toUpperCase().replace(/[^A-Z2-9]/g,"X")+"XXXXX").slice(0,5);
}

function enterTable(room){
  state.room=room;
  $("browserView").classList.add("is-hidden");
  $("tableView").classList.remove("is-hidden");
  $("tableTitle").textContent=room.name;
  $("tableCode").textContent=`#${room.code} · ${room.status}`;
  history.replaceState({}, "", `${location.pathname}?room=${room.code}`);
  renderTable();
  initThreeTable();
}

function createLocalRoom(solo=false){
  const code=solo?"SOLO":randomCode();
  const room={
    code,name:solo?"Solo training":$("roomName").value.trim()||"TRIO Table",
    hostId:state.profile.id,seats:solo?1:Number($("roomSeats").value),
    isPrivate:$("roomPrivacy").value==="private",status:"WAITING",
    players:solo
      ?[{id:state.profile.id,name:state.profile.name,isBot:false,hand:[]},{id:"bot-cipher",name:"Cipher",isBot:true,hand:[]},{id:"bot-null",name:"Null",isBot:true,hand:[]}]
      :[{id:state.profile.id,name:state.profile.name,isBot:false,hand:[]}],
    turn:0,seed:null,deck:[],drawIndex:0,dealerId:null
  };
  if(!solo){
    state.rooms.set(code,{roomId:code,name:room.name,host:state.profile.name,count:room.players.length,maxSeats:room.seats,isPrivate:room.isPrivate,status:"WAITING"});
    renderRooms();
  }
  enterTable(room);
  return room;
}

async function persistRoom(room){
  if(!state.sb||!state.session)return;
  const {error}=await state.sb.from("rooms").upsert({id:room.code,name:room.name,host_id:state.session.user.id,max_seats:room.seats,is_private:room.isPrivate,status:room.status},{onConflict:"id"});
  if(error)$("roomFormMessage").textContent=diagnosticError("Room create failed",error);
  return error;
}

async function joinRoom(code){
  const local=state.rooms.get(code);
  if(local){
    enterTable({code,name:local.name,hostId:"remote-host",seats:local.maxSeats,isPrivate:local.isPrivate,status:local.status,players:[{id:"remote-host",name:local.host,isBot:false,hand:[]},{id:state.profile.id,name:state.profile.name,isBot:false,hand:[]}],turn:0,seed:null,deck:[],drawIndex:0});
    return;
  }
  toast("That room is not available in this lobby.");
}

function dealRound(){
  const room=state.room;
  if(!room)return;
  if(room.status==="IN_PROGRESS"){toast("Round already in progress");return}
  room.seed=`${room.code}:${Date.now()}`;
  room.deck=makeSeededDeck(room.seed);
  room.drawIndex=0;
  room.players.forEach((player)=>player.hand=[]);
  room.players.forEach((player)=>{
    player.hand=[room.deck[room.drawIndex++],room.deck[room.drawIndex++],room.deck[room.drawIndex++]];
  });
  room.status="IN_PROGRESS";
  room.turn=0;
  $("tableCode").textContent=`#${room.code} · IN PROGRESS`;
  addTableLog("Round dealt.");
  dealAnimation(room.players.find((player)=>player.id===state.profile.id)?.hand||[]);
  const instant=room.players.find((player)=>evaluate(player.hand).sequence);
  if(instant){finishRound([instant.id],"INSTANT_SEQUENCE");return}
  renderTable();
  maybeBotTurn();
}

function drawDiscard(playerId,index){
  const room=state.room;
  if(!room||room.status!=="IN_PROGRESS")return;
  const player=room.players[room.turn];
  if(player?.id!==playerId)return;
  if(room.drawIndex>=room.deck.length){
    room.deck=makeSeededDeck(`${room.seed}:reset:${room.drawIndex}`);
    room.drawIndex=0;
  }
  player.hand.push(room.deck[room.drawIndex++]);
  player.hand.splice(index,1);
  if(evaluate(player.hand).sequence){finishRound([player.id],"INSTANT_SEQUENCE");return}
  room.turn=(room.turn+1)%room.players.length;
  renderTable();
  maybeBotTurn();
}

function dropEarly(playerId){
  const room=state.room;
  if(!room||room.status!=="IN_PROGRESS")return;
  const dropper=room.players.find((player)=>player.id===playerId);
  if(!dropper)return;
  const score=evaluate(dropper.hand).score;
  const others=room.players.filter((player)=>player.id!==playerId);
  if(!others.some((player)=>evaluate(player.hand).score<=score)){finishRound([playerId],"AUTO_WIN_DROP");return}
  const minimum=Math.min(...room.players.map((player)=>evaluate(player.hand).score));
  finishRound(room.players.filter((player)=>evaluate(player.hand).score===minimum).map((player)=>player.id),"SHOWDOWN");
}

function finishRound(winnerIds,reason){
  const room=state.room;
  room.status="WAITING";
  const results=room.players.map((player)=>({id:player.id,name:player.name,cards:player.hand,evaluation:evaluate(player.hand),won:winnerIds.includes(player.id)}));
  const losers=[...results].sort((a,b)=>b.evaluation.score-a.evaluation.score);
  room.dealerId=(losers[0]||results[0])?.id;
  $("tableCode").textContent=`#${room.code} · WAITING`;
  addTableLog(`${reason}: ${results.map((r)=>`${r.name} ${r.evaluation.score}`).join(" · ")}`);
  renderShowdown(results,reason,room.dealerId);
  if(!state.sb){
    const won=winnerIds.includes(state.profile.id);
    if(won)state.profile.wins++;
    state.profile.games++;
    state.profile.shards+=won?30:10;
    renderIdentity();
  }
  renderTable();
  commitRound(winnerIds,results);
}

function maybeBotTurn(){
  const room=state.room;
  if(!room||room.status!=="IN_PROGRESS")return;
  const player=room.players[room.turn];
  if(!player?.isBot)return;
  setTimeout(()=>{
    if(!state.room||state.room.status!=="IN_PROGRESS")return;
    const index=Math.floor(Math.random()*player.hand.length);
    drawDiscard(player.id,index);
  },720);
}

function renderTable(){
  const room=state.room;
  if(!room)return;
  $("seatCountLabel").textContent=`${room.players.length}/${room.seats}`;
  $("seatList").innerHTML=room.players.map((player,index)=>`
    <div class="seat-row ${index===room.turn&&room.status==="IN_PROGRESS"?"turn":""}">
      <strong>${escapeHtml(player.name)}</strong>
      <span>${player.id===room.hostId?"Host":""}</span>
    </div>`).join("");
  $("opponentSeats").innerHTML=room.players.filter((player)=>player.id!==state.profile.id).map((player,index)=>`
    <div class="opponent-seat ${room.players.indexOf(player)===room.turn&&room.status==="IN_PROGRESS"?"turn":""}">
      <span class="mini-avatar">${escapeHtml(player.name[0]||"P")}</span>
      <strong>${escapeHtml(player.name)}</strong>
    </div>`).join("");
  const me=room.players.find((player)=>player.id===state.profile.id)||room.players[0];
  const evaluation=evaluate(me?.hand||[]);
  $("playerHand").innerHTML=(me?.hand||[]).map((card,index)=>{
    const [suit,color]=SUITS.find(([value])=>value===card.suit)||["","black"];
    const playable=room.status==="IN_PROGRESS"&&room.players[room.turn]?.id===state.profile.id;
    return `<button class="card ${color} ${playable?"playable":""} ${evaluation.canceled.has(card.rank)?"canceled":""} ${evaluation.sequence?"sequence":""}" data-card="${index}" aria-label="${card.rank}${suit}">
      <span class="rank">${card.rank}</span><span class="suit">${suit}</span>
    </button>`;
  }).join("");
  $("playerHand").querySelectorAll("[data-card]").forEach((card)=>{
    card.addEventListener("click",()=>drawDiscard(state.profile.id,Number(card.dataset.card)));
  });
  const turn=room.players[room.turn];
  $("turnIndicator").textContent=room.status==="IN_PROGRESS"?(turn?.id===state.profile.id?"Your turn":`${turn?.name||"Player"}'s turn`):"Waiting";
  $("gameHint").textContent=room.status==="IN_PROGRESS"?`Score ${evaluation.score}${evaluation.sequence?" · SEQUENCE":""}`:"Waiting for the dealer";
  $("dealButton").disabled=room.status==="IN_PROGRESS";
  $("dropButton").disabled=room.status!=="IN_PROGRESS";
}

function addTableLog(message){
  const node=document.createElement("div");
  node.textContent=message;
  $("tableLog").prepend(node);
  const activity=document.createElement("div");
  activity.textContent=message;
  $("activityFeed").prepend(activity);
}

function renderShowdown(results,reason,dealerId){
  $("showdownTitle").textContent=reason==="SHOWDOWN"?"Round showdown":reason==="AUTO_WIN_DROP"?"Early-drop auto win":"Instant sequence";
  $("showdownBody").innerHTML=results.map((result)=>`
    <section class="showdown-player">
      <strong>${escapeHtml(result.name)} ${result.won?"— WIN":""}</strong>
      <div>Score ${result.evaluation.sequence?"SEQUENCE":result.evaluation.score}</div>
      <div class="showdown-cards">${result.cards.map((card)=>`<span class="mini-card">${card.rank}${card.suit}</span>`).join("")}</div>
    </section>`).join("")+`
    <section class="showdown-player"><strong>Next shuffler</strong><div>${escapeHtml(results.find((result)=>result.id===dealerId)?.name||"—")}</div></section>`;
  $("showdownDialog").showModal();
}

async function commitRound(winnerIds,results){
  if(!state.sb||!state.session||!state.room)return;
  const canonical=JSON.stringify({roundId:state.room.seed,winnerIds,results:results.map((result)=>({id:result.id,score:result.evaluation.score,won:result.won}))});
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical));
  const commitHash=[...new Uint8Array(digest)].map((byte)=>byte.toString(16).padStart(2,"0")).join("");
  const {error}=await state.sb.functions.invoke("round_commit",{body:{roundId:state.room.seed,roomId:state.room.code,commitHash,canonical,winnerId:winnerIds[0],playerIds:results.map((result)=>result.id),results:results.map((result)=>({id:result.id,score:result.evaluation.score}))}});
  if(error)toast(diagnosticError("Round commit failed",error));
  else toast("Round committed");
}

const cosmetics=[
  {id:"name-cyan",type:"name",name:"Laser Cyan",cost:120,preview:"Laser Cyan",style:"name-cyan"},
  {id:"name-pink",type:"name",name:"Hot Pink",cost:120,preview:"Hot Pink",style:"name-pink"},
  {id:"name-gold",type:"name",name:"Gold Rush",cost:180,preview:"Gold Rush",style:"name-gold"},
  {id:"gradient-candy",type:"name",name:"Candy Gradient",cost:260,preview:"Candy",style:"gradient-candy"},
  {id:"gradient-sun",type:"name",name:"Sunset Gradient",cost:260,preview:"Sunset",style:"gradient-sun"},
  {id:"gradient-mint",type:"name",name:"Mint Gradient",cost:260,preview:"Mint",style:"gradient-mint"},
  {id:"badge-star",type:"badge",name:"Star Player",cost:90,preview:"★"},
  {id:"badge-crown",type:"badge",name:"Crown",cost:220,preview:"♛"},
  {id:"card-back-neon",type:"back",name:"Neon Circuit",cost:300,preview:"TRIO"},
  {id:"card-back-sunset",type:"back",name:"Sunset Deck",cost:300,preview:"TRIO"}
];

function renderShop(){
  $("shopGrid").innerHTML=cosmetics.map((item)=>{
    const owned=state.profile.owned.includes(item.id);
    const equipped=(state.profile.equipped[item.type]||"")==item.id;
    return `<article class="shop-item">
      <div class="shop-preview ${item.style||""}">${escapeHtml(item.preview)}</div>
      <strong>${escapeHtml(item.name)}</strong>
      <small>${item.type}</small>
      ${owned
        ?`<button class="button" data-equip="${item.id}" ${equipped?"disabled":""}>${equipped?"Equipped":"Equip"}</button>`
        :`<button class="button primary" data-buy="${item.id}" ${state.profile.shards<item.cost?"disabled":""}>${item.cost} shards</button>`}
    </article>`;
  }).join("");
  $("shopGrid").querySelectorAll("[data-buy]").forEach((button)=>button.addEventListener("click",()=>buyCosmetic(button.dataset.buy)));
  $("shopGrid").querySelectorAll("[data-equip]").forEach((button)=>button.addEventListener("click",()=>equipCosmetic(button.dataset.equip)));
}

async function buyCosmetic(id){
  const item=cosmetics.find((entry)=>entry.id===id);
  if(!item||state.profile.owned.includes(id))return;
  if(state.sb&&state.session){
    const {data,error}=await state.sb.rpc("purchase_cosmetic",{p_item:id});
    if(error){toast(diagnosticError("Purchase failed",error));return}
    applyProfile(data);
  }else{
    if(state.profile.shards<item.cost)return;
    state.profile.shards-=item.cost;
    state.profile.owned.push(id);
    renderIdentity();
    renderShop();
  }
  toast(`${item.name} unlocked`);
}

async function equipCosmetic(id){
  const item=cosmetics.find((entry)=>entry.id===id);
  if(!item||!state.profile.owned.includes(id))return;
  if(state.sb&&state.session){
    const {data,error}=await state.sb.rpc("equip_cosmetic",{p_item:id});
    if(error){toast(diagnosticError("Equip failed",error));return}
    applyProfile(data);
  }else{
    state.profile.equipped[item.type]=id;
    renderShop();
  }
  toast(`${item.name} equipped`);
}

function renderProfile(){
  $("profileAvatar").textContent=(state.profile.name||"G")[0].toUpper();
  $("profileName").textContent=state.profile.name;
  $("profileEmail").textContent=state.profile.email||"Unranked";
  $("profileElo").textContent=state.profile.elo;
  $("profileWins").textContent=state.profile.wins;
  $("profileGames").textContent=state.profile.games;
  $("profileAccuracy").textContent=`${state.profile.games?Math.round(state.profile.wins/state.profile.games*100):0}%`;
  $("profileShards").textContent=state.profile.shards;
  $("profileProgress").style.width=`${Math.max(8,Math.min(100,(state.profile.elo-1000)/12))}%`;
}

async function initThreeTable(){
  if(state.three)return;
  try{
    const THREE=await import("https://esm.sh/three@0.170.0");
    const host=$("tableStage");
    const canvas=$("tableCanvas");
    const renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true});
    renderer.setPixelRatio(Math.min(devicePixelRatio,2));
    const scene=new THREE.Scene();
    const camera=new THREE.PerspectiveCamera(38,1,.1,100);
    camera.position.set(0,8.2,9.2);
    camera.lookAt(0,0,0);
    const table=new THREE.Mesh(
      new THREE.CylinderGeometry(5.2,5.5,.38,64),
      new THREE.MeshStandardMaterial({color:0x174f48,roughness:.48,metalness:.12})
    );
    table.scale.z=.64;
    table.position.y=-.22;
    scene.add(table);
    const rim=new THREE.Mesh(
      new THREE.TorusGeometry(5.18,.09,12,64),
      new THREE.MeshStandardMaterial({color:0x67dcff,emissive:0x164d63,emissiveIntensity:1.2})
    );
    rim.rotation.x=Math.PI/2;
    rim.scale.y=.64;
    rim.position.y=.02;
    scene.add(rim);
    const center=new THREE.Mesh(
      new THREE.RingGeometry(.65,1.48,64),
      new THREE.MeshBasicMaterial({color:0xff67c7,transparent:true,opacity:.7,side:THREE.DoubleSide})
    );
    center.rotation.x=-Math.PI/2;
    center.position.y=.02;
    scene.add(center);
    scene.add(new THREE.HemisphereLight(0xd6efff,0x160814,2.2));
    const light=new THREE.PointLight(0x67dcff,18,24);
    light.position.set(-4,6,5);
    scene.add(light);
    const deck=new THREE.Group();
    for(let i=0;i<6;i++){
      const card=new THREE.Mesh(
        new THREE.BoxGeometry(.88,1.16,.025),
        new THREE.MeshStandardMaterial({color:i%2?0x293366:0x45529a,emissive:0x17214d,emissiveIntensity:.7})
      );
      card.position.y=i*.03;
      deck.add(card);
    }
    deck.rotation.x=-Math.PI/2;
    deck.position.set(0,.28,-.2);
    scene.add(deck);
    state.three={THREE,renderer,scene,camera,host,cards:[]};
    resizeThree();
    new ResizeObserver(resizeThree).observe(host);
    animateThree();
  }catch(error){
    console.error("Three.js initialization failed",error);
  }
}

function resizeThree(){
  if(!state.three)return;
  const {renderer,camera,host}=state.three;
  const width=host.clientWidth,height=host.clientHeight;
  renderer.setSize(width,height,false);
  camera.aspect=width/Math.max(1,height);
  camera.updateProjectionMatrix();
}

function animateThree(time=0){
  if(!state.three)return;
  requestAnimationFrame(animateThree);
  const {renderer,scene,camera,cards}=state.three;
  cards.forEach((card,index)=>{
    if(card.userData.deal){
      const deal=card.userData.deal;
      const elapsed=Math.max(0,Math.min(1,(time-deal.start)/720));
      const eased=1-Math.pow(1-elapsed,3);
      card.position.x=deal.targetX*eased;
      card.position.z=-.18+(2.18+.18)*eased;
      card.position.y=.38+(1.1-.38)*eased;
      card.rotation.x=-1.18+.38*eased;
      if(elapsed>=1)delete card.userData.deal;
    }
    card.rotation.z+=((index%2?-1:1)*.012-card.rotation.z)*.02;
  });
  renderer.render(scene,camera);
}

function dealAnimation(cards){
  if(!state.three)return;
  const {THREE,scene,cards:meshes}=state.three;
  meshes.forEach((mesh)=>scene.remove(mesh));
  meshes.length=0;
  cards.slice(0,6).forEach((cardData,index)=>{
    const canvas=document.createElement("canvas");
    canvas.width=256;canvas.height=360;
    const context=canvas.getContext("2d");
    context.fillStyle="#f5f3ec";context.fillRect(0,0,256,360);
    context.strokeStyle="#202331";context.lineWidth=10;context.strokeRect(5,5,246,350);
    context.fillStyle=(cardData.suit==="♥"||cardData.suit==="♦")?"#dc3158":"#171827";
    context.font="900 58px Georgia";context.fillText(String(cardData.rank),22,70);
    context.font="900 150px Georgia";context.textAlign="center";context.fillText(cardData.suit,128,225);
    const texture=new THREE.CanvasTexture(canvas);
    texture.colorSpace=THREE.SRGBColorSpace;
    const mesh=new THREE.Mesh(
      new THREE.BoxGeometry(.92,1.28,.035),
      new THREE.MeshStandardMaterial({map:texture,roughness:.5})
    );
    mesh.position.set(0,.38,-.18);
    mesh.rotation.set(-1.18,0,0);
    mesh.userData.deal={start:performance.now()+index*90,targetX:(index-(Math.min(cards.length,6)-1)/2)*1.02};
    scene.add(mesh);meshes.push(mesh);
  });
}

async function toggleLiveKit(){
  if(state.livekitRoom){
    await disconnectVoice();
    return;
  }
  if(!config.livekitUrl||!config.livekitTokenEndpoint){
    toast("LiveKit is not configured.");
    return;
  }
  if(!state.session){
    toast("Sign in before joining voice.");
    return;
  }
  try{
    const tokenResponse=await fetch(config.livekitTokenEndpoint,{
      method:"POST",
      headers:{authorization:`Bearer ${state.session.access_token}`,"content-type":"application/json"},
      body:JSON.stringify({room:state.room?.code||"TRIO",identity:state.profile.id,name:state.profile.name})
    });
    const payload=await tokenResponse.json();
    if(!tokenResponse.ok)throw new Error(payload.error||payload.message||`HTTP ${tokenResponse.status}`);
    state.livekitModule=state.livekitModule||await import("https://esm.sh/livekit-client@2");
    state.livekitRoom=new state.livekitModule.Room();
    state.livekitRoom.on(state.livekitModule.RoomEvent.TrackSubscribed,(track,publication,participant)=>{
      if(track.kind==="audio"){
        const audio=track.attach();
        audio.id=`audio-${participant.identity}`;
        $("audioContainer").append(audio);
      }
    });
    await state.livekitRoom.connect(config.livekitUrl,payload.token);
    await state.livekitRoom.localParticipant.setMicrophoneEnabled(true);
    $("voiceButton").textContent="Voice on";
    $("voicePeerCount").textContent=state.livekitRoom.remoteParticipants.size;
    toast("LiveKit voice connected");
  }catch(error){
    toast(diagnosticError("LiveKit failed",error));
  }
}

async function disconnectVoice(){
  if(state.livekitRoom){
    await state.livekitRoom.disconnect();
    state.livekitRoom=null;
  }
  state.localStream?.getTracks().forEach((track)=>track.stop());
  state.localStream=null;
  state.peers.forEach((peer)=>peer.close());
  state.peers.clear();
  $("audioContainer").replaceChildren();
  $("voiceButton").textContent="Voice off";
  $("voicePeerCount").textContent="0";
}

async function healthSnapshot(){
  const session=state.session;
  return [
    `Origin: ${location.origin}`,
    `Supabase configured: ${isConfigured()}`,
    `Session: ${session?"active":"none"}`,
    `auth.uid(): ${session?.user?.id||"none"}`,
    `Token expiry: ${session?.expires_at?new Date(session.expires_at*1000).toISOString(): "none"}`,
    `Realtime lobby: ${state.lobby?"initialized":"none"}`,
    `LiveKit endpoint: ${config.livekitTokenEndpoint?"configured":"missing"}`
  ].join("\n");
}

async function verifyDatabase(){
  if(!state.sb||!state.session){$("healthOutput").textContent+="\nDB verify: no authenticated session";return}
  const callsign=state.profile.name;
  const {data,error}=await state.sb.rpc("upsert_callsign",{p_callsign:callsign});
  if(error){$("healthOutput").textContent+=`\nDB verify FAILED\n${diagnosticError("RPC",error)}`;return}
  const {data:read,error:readError}=await state.sb.from("trio_profiles").select("id,callsign,elo,wins,games_played").eq("id",data.id).single();
  if(readError){$("healthOutput").textContent+=`\nDB read-back FAILED\n${diagnosticError("Read",readError)}`;return}
  $("healthOutput").textContent+=`\nDB verify OK\n${JSON.stringify(read)}`;
}

function bindEvents(){
  $("brandButton").addEventListener("click",()=>{ $("tableView").classList.add("is-hidden");$("browserView").classList.remove("is-hidden");history.replaceState({}, "", location.pathname); });
  $("loginTab").addEventListener("click",()=>setAuthMode("login"));
  $("signupTab").addEventListener("click",()=>setAuthMode("signup"));
  $("authForm").addEventListener("submit",submitAuth);
  $("closeAuthButton").addEventListener("click",()=>{ if(state.session) $("authDialog").close(); });
  $("unrankedButton").addEventListener("click",()=>{ state.profile.name="Unranked Guest";state.profile.email="";renderIdentity();$("authDialog").close();toast("Unranked solo mode"); });
  $("createRoomButton").addEventListener("click",()=>{
    if(!state.session&&state.mode==="supabase"){ $("authDialog").showModal();return}
    $("roomDialog").showModal();
  });
  $("closeRoomButton").addEventListener("click",()=>$("roomDialog").close());
  $("roomForm").addEventListener("submit",async(event)=>{
    event.preventDefault();
    const room=createLocalRoom(false);
    const error=await persistRoom(room);
    if(!error)$("roomDialog").close();
  });
  $("soloButton").addEventListener("click",()=>createLocalRoom(true));
  $("joinCodeButton").addEventListener("click",()=>joinRoom($("joinCode").value.trim().toUpperCase()));
  $("roomSearch").addEventListener("input",renderRooms);
  $("roomFilter").addEventListener("change",renderRooms);
  $("refreshRoomsButton").addEventListener("click",()=>syncLobbyPresence());
  $("dealButton").addEventListener("click",dealRound);
  $("dropButton").addEventListener("click",()=>dropEarly(state.profile.id));
  $("leaveButton").addEventListener("click",async()=>{await disconnectVoice();$("tableView").classList.add("is-hidden");$("browserView").classList.remove("is-hidden");history.replaceState({}, "", location.pathname);});
  $("voiceButton").addEventListener("click",toggleLiveKit);
  $("muteButton").addEventListener("click",async()=>{
    if(!state.livekitRoom)return;
    const enabled=state.livekitRoom.localParticipant.isMicrophoneEnabled;
    await state.livekitRoom.localParticipant.setMicrophoneEnabled(!enabled);
  });
  $("deafenButton").addEventListener("click",()=>{
    document.querySelectorAll("#audioContainer audio").forEach((audio)=>audio.muted=!audio.muted);
  });
  $("pttButton").addEventListener("pointerdown",()=>state.livekitRoom?.localParticipant.setMicrophoneEnabled(true));
  $("pttButton").addEventListener("pointerup",()=>state.livekitRoom?.localParticipant.setMicrophoneEnabled(false));
  $("pttButton").addEventListener("pointercancel",()=>state.livekitRoom?.localParticipant.setMicrophoneEnabled(false));
  $("profileButton").addEventListener("click",()=>{$("profileDialog").showModal();renderProfile()});
  $("closeProfileDialog").addEventListener("click",()=>$("profileDialog").close());
  $("shopButton").addEventListener("click",()=>{$("shopDialog").showModal();renderShop()});
  $("closeShopDialog").addEventListener("click",()=>$("shopDialog").close());
  $("closeShowdown").addEventListener("click",()=>$("showdownDialog").close());
  $("healthButton").addEventListener("click",async()=>{$("healthDrawer").classList.add("open");$("healthDrawer").setAttribute("aria-hidden","false");$("healthOutput").textContent=await healthSnapshot()});
  $("closeHealth").addEventListener("click",()=>{$("healthDrawer").classList.remove("open");$("healthDrawer").setAttribute("aria-hidden","true")});
  $("verifyDatabaseButton").addEventListener("click",verifyDatabase);
  document.querySelectorAll("[data-taunt]").forEach((button)=>button.addEventListener("click",()=>{addTableLog(`${state.profile.name}: ${button.dataset.taunt}`);toast(button.dataset.taunt)}));
  window.addEventListener("pagehide",disconnectVoice);
  window.addEventListener("beforeunload",disconnectVoice);
}

async function start(){
  bindEvents();
  setAuthMode("login");
  renderShop();
  renderProfile();
  renderIdentity();
  await bootSupabase();
  const params=new URLSearchParams(location.search);
  if(params.get("room"))$("joinCode").value=params.get("room").toUpperCase();
  setTimeout(()=>{
    $("bootScreen").classList.add("done");
    $("app").classList.remove("is-hidden");
  },550);
}

start();
