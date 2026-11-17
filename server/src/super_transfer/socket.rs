use super::*;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use tokio::sync::OwnedSemaphorePermit;
pub(super) struct Peer {
    pub hash: String,
    pub issued: Instant,
    pub tx: Option<mpsc::Sender<Message>>,
    connection: Option<Uuid>,
}
pub(super) struct Room {
    pub expires: DateTime<Utc>,
    pub sender: Option<(Uuid, mpsc::Sender<Message>)>,
    pub peers: HashMap<Uuid, Peer>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Receive {
    manifest_sha256: String,
    confirmed: bool,
}
pub(super) async fn receive(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    Json(input): Json<Receive>,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    if t.status != "ready"
        || !input.confirmed
        || t.manifest_sha256.as_deref() != Some(&input.manifest_sha256)
    {
        return Err(fail(StatusCode::CONFLICT, "请先复核任务清单并再次确认接收"));
    }
    let session = Uuid::new_v4();
    let token = new_token();
    let mut rooms = state.shared.rooms.lock().map_err(|_| busy())?;
    if !rooms.contains_key(&id) && rooms.len() >= 128 {
        return Err(busy());
    }
    let room = rooms.entry(id).or_insert_with(|| Room {
        expires: t.expires_at,
        sender: None,
        peers: HashMap::new(),
    });
    room.peers
        .retain(|_, p| p.tx.is_some() || p.issued.elapsed() < Duration::from_secs(300));
    if room.peers.len() >= 32 {
        return Err(fail(
            StatusCode::TOO_MANY_REQUESTS,
            "此任务待连接会话较多，请稍后再试",
        ));
    }
    room.peers.insert(
        session,
        Peer {
            hash: hex_hash(token.as_bytes()),
            issued: Instant::now(),
            tx: None,
            connection: None,
        },
    );
    Ok(Json(
        json!({"session":session,"token":token,"expires_seconds":300}),
    ))
}
pub(super) async fn upgrade(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    if t.status != "ready" {
        return Err(fail(StatusCode::CONFLICT, "任务尚未发布或已经关闭"));
    }
    let permit = state
        .shared
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| busy())?;
    Ok(upgrade
        .max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |socket| connected(state, t, socket, permit)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Join {
    role: String,
    token: String,
    #[serde(default)]
    session: Option<Uuid>,
}
fn text(v: Value) -> Message {
    Message::Text(v.to_string().into())
}
async fn send(tx: &mpsc::Sender<Message>, message: Message) -> bool {
    tokio::time::timeout(Duration::from_secs(15), tx.send(message))
        .await
        .is_ok_and(|v| v.is_ok())
}
async fn connected(
    state: TransferState,
    t: Task,
    mut socket: WebSocket,
    _permit: OwnedSemaphorePermit,
) {
    let join = tokio::time::timeout(Duration::from_secs(10), socket.recv()).await;
    let Ok(Some(Ok(Message::Text(first)))) = join else {
        return;
    };
    if first.len() > 1024 {
        return;
    }
    let Ok(join) = serde_json::from_str::<Join>(&first) else {
        return;
    };
    let connection = Uuid::new_v4();
    let (tx, mut rx) = mpsc::channel::<Message>(32);
    let is_sender = join.role == "sender";
    let session = join.session;
    if is_sender {
        if !same(&t.owner_hash, &hex_hash(join.token.as_bytes())) {
            return;
        }
    } else if join.role != "receiver" || session.is_none() {
        return;
    }
    let notifications = {
        let Ok(mut rooms) = state.shared.rooms.lock() else {
            return;
        };
        if !rooms.contains_key(&t.id) && rooms.len() >= 128 {
            return;
        }
        let room = rooms.entry(t.id).or_insert_with(|| Room {
            expires: t.expires_at,
            sender: None,
            peers: HashMap::new(),
        });
        if is_sender {
            if let Some((_, old)) = &room.sender {
                let _ = old.try_send(Message::Close(None));
            }
            room.sender = Some((connection, tx.clone()));
            room.peers
                .iter()
                .filter_map(|(id, p)| p.tx.clone().map(|peer| (*id, peer)))
                .collect::<Vec<_>>()
        } else {
            if join.role != "receiver" {
                return;
            }
            let Some(session) = session else {
                return;
            };
            if room.peers.values().filter(|p| p.tx.is_some()).count() >= 4
                && !room.peers.get(&session).is_some_and(|p| p.tx.is_some())
            {
                return;
            }
            let Some(peer) = room.peers.get_mut(&session) else {
                return;
            };
            if peer.issued.elapsed() > Duration::from_secs(300)
                || !same(&peer.hash, &hex_hash(join.token.as_bytes()))
            {
                return;
            }
            if let Some(old) = &peer.tx {
                let _ = old.try_send(Message::Close(None));
            }
            peer.tx = Some(tx.clone());
            peer.connection = Some(connection);
            room.sender
                .as_ref()
                .map(|(_, sender)| vec![(session, sender.clone())])
                .unwrap_or_default()
        }
    };
    let joined = socket
        .send(text(
            json!({"type":"joined","role":join.role,"session":session}),
        ))
        .await
        .is_ok();
    if joined {
        for (peer_id, peer) in notifications {
            if is_sender {
                let _ = send(&peer, text(json!({"type":"sender","online":true}))).await;
                let _ = tx.try_send(text(json!({"type":"peer","session":peer_id,"online":true})));
            } else {
                let _ = send(
                    &peer,
                    text(json!({"type":"peer","session":peer_id,"online":true})),
                )
                .await;
                let _ = tx.try_send(text(json!({"type":"sender","online":true})));
            }
        }
    }
    let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
    let mut alive = Instant::now();
    let mut controls = 0u32;
    let mut control_at = Instant::now();
    loop {
        if !joined {
            break;
        }
        tokio::select! {
         outbound=rx.recv()=>{let Some(outbound)=outbound else{break;};let closing=matches!(outbound,Message::Close(_));if socket.send(outbound).await.is_err()||closing{break;}},
         incoming=socket.recv()=>{let Some(Ok(message))=incoming else{break;};alive=Instant::now();match message{
          Message::Text(data)=>{
           if data.len()>32768{break;}
           if control_at.elapsed()>Duration::from_secs(1){controls=0;control_at=Instant::now();}controls+=1;if controls>500{break;}
           let Ok(mut v)=serde_json::from_str::<Value>(&data)else{break;};
           if v["type"]!="signal"{break;}
           let peer_id=if is_sender{v["session"].as_str().and_then(|s|Uuid::parse_str(s).ok())}else{session};let Some(peer_id)=peer_id else{break;};
           v["session"]=json!(peer_id);
           let destination={let Ok(rooms)=state.shared.rooms.lock()else{break;};let Some(room)=rooms.get(&t.id)else{break;};
            if is_sender{if !room.sender.as_ref().is_some_and(|s|s.0==connection){break;}room.peers.get(&peer_id).and_then(|p|p.tx.clone())}
            else{if !room.peers.get(&peer_id).is_some_and(|p|p.connection==Some(connection)){break;}room.sender.as_ref().map(|s|s.1.clone())}};
           if let Some(destination)=destination{if !send(&destination,text(v)).await{break;}}
          },
          Message::Binary(data)=>{
           // Only sender payload frames can enter the encrypted cache. Receiver
           // content is never accepted; transfer is unidirectional per task.
           if !is_sender||data.len()<40||data.len()>65536{break;}
           let Ok(peer_id)=Uuid::from_slice(&data[..16])else{break;};let packet=&data[16..];
           let destination={let Ok(rooms)=state.shared.rooms.lock()else{break;};let Some(room)=rooms.get(&t.id)else{break;};if !room.sender.as_ref().is_some_and(|s|s.0==connection){break;}room.peers.get(&peer_id).and_then(|p|p.tx.clone())};
           if let Ok(mut cache)=state.shared.cache.lock(){cache.push(t.id,t.expires_at,t.entry_count,packet);}
           if let Some(destination)=destination{if !send(&destination,Message::Binary(Bytes::copy_from_slice(packet))).await{break;}}
          },Message::Ping(bytes)=>{if socket.send(Message::Pong(bytes)).await.is_err(){break;}},Message::Pong(_)=>{},Message::Close(_)=>break,
         }},
         _=heartbeat.tick()=>{if alive.elapsed()>Duration::from_secs(90)||Utc::now()>=t.expires_at||!state.shared.rooms.lock().is_ok_and(|rooms|rooms.contains_key(&t.id)){break;}if socket.send(Message::Ping(Bytes::new())).await.is_err(){break;}}
        }
    }
    let notifications = {
        let Ok(mut rooms) = state.shared.rooms.lock() else {
            return;
        };
        let Some(room) = rooms.get_mut(&t.id) else {
            return;
        };
        if is_sender {
            if room.sender.as_ref().is_some_and(|s| s.0 == connection) {
                room.sender = None;
                room.peers
                    .values()
                    .filter_map(|p| p.tx.clone())
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        } else {
            let removed = session.is_some_and(|id| {
                if room
                    .peers
                    .get(&id)
                    .is_some_and(|p| p.connection == Some(connection))
                {
                    room.peers.remove(&id);
                    true
                } else {
                    false
                }
            });
            if removed {
                room.sender
                    .as_ref()
                    .map(|s| vec![s.1.clone()])
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        }
    };
    for dest in notifications {
        let event = if is_sender {
            json!({"type":"sender","online":false})
        } else {
            json!({"type":"peer","session":session,"online":false})
        };
        let _ = dest.try_send(text(event));
    }
}
