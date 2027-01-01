//! Kafka-API (Redpanda) implementation of the broker traits, behind the
//! `redpanda` feature. NATS stays the default; this exists to prove the broker
//! seam is real and to back the NATS-vs-Redpanda benchmark.
//!
//! Idempotency note: Kafka has no built-in publish dedup like NATS `Nats-Msg-Id`.
//! Correctness here relies entirely on the inbox table (`record_fraud` /
//! `record_stats` claim atomically), which is exactly why that pattern is
//! broker-agnostic and already in place.

use async_trait::async_trait;
use rdkafka::admin::{AdminClient, AdminOptions, NewTopic, TopicReplication};
use rdkafka::client::DefaultClientContext;
use rdkafka::config::ClientConfig;
use rdkafka::consumer::{CommitMode, Consumer, StreamConsumer};
use rdkafka::producer::{FutureProducer, FutureRecord};
use rdkafka::{Offset, TopicPartitionList};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use super::broker::{
    BrokerError, EventConsumer, EventHandler, EventPublisher, IncomingEvent, MAX_DELIVER,
    SUBJECT_TRANSFER_POSTED,
};
use super::store::DeadLetterStore;
use super::{analytics, fraud};

type Publisher = Arc<dyn EventPublisher>;
type ConsumerArc = Arc<dyn EventConsumer>;

/// A subject maps 1:1 to a Kafka topic name (dots are valid in Kafka topics).
pub fn subject_to_topic(subject: &str) -> &str {
    subject
}

/// Build a publisher and the two consumer groups against `brokers`.
pub async fn build(
    brokers: &str,
    dlq: Arc<dyn DeadLetterStore>,
) -> Result<(Publisher, ConsumerArc, ConsumerArc), BrokerError> {
    let topic = subject_to_topic(SUBJECT_TRANSFER_POSTED).to_string();
    ensure_topic(brokers, &topic).await?;

    let publisher: Publisher = Arc::new(RedpandaPublisher::new(brokers)?);
    let fraud_c: ConsumerArc = Arc::new(RedpandaConsumer::new(
        brokers,
        fraud::CONSUMER,
        &topic,
        dlq.clone(),
    )?);
    let analytics_c: ConsumerArc = Arc::new(RedpandaConsumer::new(
        brokers,
        analytics::CONSUMER,
        &topic,
        dlq,
    )?);
    Ok((publisher, fraud_c, analytics_c))
}

async fn ensure_topic(brokers: &str, topic: &str) -> Result<(), BrokerError> {
    let admin: AdminClient<DefaultClientContext> = ClientConfig::new()
        .set("bootstrap.servers", brokers)
        .create()?;
    let new = NewTopic::new(topic, 1, TopicReplication::Fixed(1));
    // Ignore "already exists"; surface anything else.
    let res = admin.create_topics([&new], &AdminOptions::new()).await?;
    for r in res {
        if let Err((name, err)) = r
            && !format!("{err:?}").contains("TopicAlreadyExists")
        {
            warn!(topic = %name, error = ?err, "create_topics returned error");
        }
    }
    Ok(())
}

pub struct RedpandaPublisher {
    producer: FutureProducer,
}

impl RedpandaPublisher {
    pub fn new(brokers: &str) -> Result<Self, BrokerError> {
        let producer = ClientConfig::new()
            .set("bootstrap.servers", brokers)
            .set("message.timeout.ms", "5000")
            .create()?;
        Ok(Self { producer })
    }
}

#[async_trait]
impl EventPublisher for RedpandaPublisher {
    async fn publish(
        &self,
        subject: &str,
        msg_id: &str,
        traceparent: Option<&str>,
        body: Vec<u8>,
    ) -> Result<(), BrokerError> {
        let topic = subject_to_topic(subject);
        let mut record = FutureRecord::to(topic).key(msg_id).payload(&body);
        if let Some(tp) = traceparent {
            record = record.headers(rdkafka::message::OwnedHeaders::new().insert(
                rdkafka::message::Header {
                    key: "traceparent",
                    value: Some(tp),
                },
            ));
        }
        self.producer
            .send(record, Duration::from_secs(5))
            .await
            .map_err(|(e, _)| Box::new(e) as BrokerError)?;
        Ok(())
    }
}

pub struct RedpandaConsumer {
    consumer: StreamConsumer,
    topic: String,
    group_id: String,
    dlq: Arc<dyn DeadLetterStore>,
}

impl RedpandaConsumer {
    pub fn new(
        brokers: &str,
        group_id: &str,
        topic: &str,
        dlq: Arc<dyn DeadLetterStore>,
    ) -> Result<Self, BrokerError> {
        let consumer: StreamConsumer = ClientConfig::new()
            .set("bootstrap.servers", brokers)
            .set("group.id", group_id)
            .set("enable.auto.commit", "false")
            .set("auto.offset.reset", "earliest")
            .create()?;
        consumer.subscribe(&[topic])?;
        Ok(Self {
            consumer,
            topic: topic.to_string(),
            group_id: group_id.to_string(),
            dlq,
        })
    }

    /// Read `offset` again, after the same pause a NATS redelivery waits.
    async fn rewind(&self, partition: i32, offset: i64) {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if let Err(e) = self.consumer.seek(
            &self.topic,
            partition,
            Offset::Offset(offset),
            Duration::from_secs(5),
        ) {
            warn!(error = %e, offset, "seek failed");
        }
    }

    fn commit_offset(&self, partition: i32, offset: i64) -> Result<(), BrokerError> {
        let mut tpl = TopicPartitionList::new();
        tpl.add_partition_offset(&self.topic, partition, Offset::Offset(offset + 1))?;
        self.consumer.commit(&tpl, CommitMode::Sync)?;
        Ok(())
    }
}

#[async_trait]
impl EventConsumer for RedpandaConsumer {
    async fn run(&self, handler: Arc<dyn EventHandler>, cancel: CancellationToken) {
        use rdkafka::message::{Headers, Message};
        use tracing::Instrument;
        use tracing_opentelemetry::OpenTelemetrySpanExt;
        // Bound reprocessing of a poison message at one offset.
        let mut last_offset: i64 = -1;
        let mut attempts: i64 = 0;
        loop {
            let msg = tokio::select! {
                _ = cancel.cancelled() => return,
                r = self.consumer.recv() => match r {
                    Ok(m) => m.detach(),
                    Err(e) => {
                        warn!(error = %e, "redpanda recv failed");
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        continue;
                    }
                }
            };

            let partition = msg.partition();
            let offset = msg.offset();
            let traceparent = msg.headers().and_then(|hs| {
                hs.iter()
                    .find(|h| h.key == "traceparent")
                    .and_then(|h| h.value)
                    .map(|v| String::from_utf8_lossy(v).into_owned())
            });
            let event = IncomingEvent {
                msg_id: msg.key().map(|k| String::from_utf8_lossy(k).into_owned()),
                traceparent,
                payload: msg.payload().map(|p| p.to_vec()).unwrap_or_default(),
            };

            let span = tracing::info_span!("consume", topic = %self.topic);
            let _ = span.set_parent(crate::otel::context_from_traceparent(
                event.traceparent.as_deref(),
            ));
            match handler.handle(&event).instrument(span).await {
                Ok(()) => {
                    if let Err(e) = self.commit_offset(partition, offset) {
                        warn!(error = %e, "commit failed");
                    }
                    last_offset = -1;
                    attempts = 0;
                }
                Err(e) => {
                    attempts = if offset == last_offset {
                        attempts + 1
                    } else {
                        1
                    };
                    last_offset = offset;
                    if attempts >= MAX_DELIVER {
                        // Dead-letter, then commit past it. If the DLQ write fails,
                        // leave the offset uncommitted so it is retried, not lost.
                        match self
                            .dlq
                            .dead_letter(
                                &self.group_id,
                                event.msg_id.as_deref(),
                                &event.payload,
                                &e.to_string(),
                                attempts,
                            )
                            .await
                        {
                            Ok(()) => {
                                warn!(error = %e, offset, attempts, "poison message dead-lettered");
                                let _ = self.commit_offset(partition, offset);
                                last_offset = -1;
                                attempts = 0;
                            }
                            Err(dlq_err) => {
                                // Stay on this offset: a later commit would skip it.
                                warn!(error = %dlq_err, offset, "dead-letter write failed, will retry");
                                self.rewind(partition, offset).await;
                            }
                        }
                    } else {
                        warn!(error = %e, offset, attempts, "handler failed, seeking back to reprocess");
                        self.rewind(partition, offset).await;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rdkafka::mocking::MockCluster;
    use std::sync::Mutex;

    /// Fails every delivery of "poison" and records the order events are seen in.
    #[derive(Default)]
    struct Handler {
        seen: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl EventHandler for Handler {
        async fn handle(&self, event: &IncomingEvent) -> Result<(), BrokerError> {
            let id = event.msg_id.clone().unwrap_or_default();
            self.seen.lock().unwrap().push(id.clone());
            if id == "poison" {
                return Err("handler boom".into());
            }
            Ok(())
        }
    }

    /// A dead-letter table that is unreachable for its first two writes.
    #[derive(Default)]
    struct FlakyDlq {
        calls: Mutex<u32>,
        stored: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl DeadLetterStore for FlakyDlq {
        async fn dead_letter(
            &self,
            _consumer: &str,
            event_id: Option<&str>,
            _payload: &[u8],
            _error: &str,
            _delivered: i64,
        ) -> Result<(), BrokerError> {
            let mut calls = self.calls.lock().unwrap();
            *calls += 1;
            if *calls <= 2 {
                return Err("dead-letter boom".into());
            }
            self.stored
                .lock()
                .unwrap()
                .push(event_id.unwrap_or_default().to_string());
            Ok(())
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_dead_letter_write_does_not_skip_the_event() {
        let cluster = MockCluster::new(1).unwrap();
        cluster.create_topic("t", 1, 1).unwrap();
        let brokers = cluster.bootstrap_servers();
        let publisher = RedpandaPublisher::new(&brokers).unwrap();
        for id in ["poison", "next"] {
            publisher.publish("t", id, None, vec![b'1']).await.unwrap();
        }

        let dlq = Arc::new(FlakyDlq::default());
        let handler = Arc::new(Handler::default());
        let consumer = RedpandaConsumer::new(&brokers, "g", "t", dlq.clone()).unwrap();
        let cancel = CancellationToken::new();
        let (h, c) = (handler.clone(), cancel.clone());
        let task = tokio::spawn(async move { consumer.run(h, c).await });

        tokio::time::timeout(Duration::from_secs(60), async {
            while !handler.seen.lock().unwrap().iter().any(|id| id == "next") {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("the event after the poison one was never handled");
        cancel.cancel();
        task.await.unwrap();

        assert_eq!(*dlq.stored.lock().unwrap(), vec!["poison"]);
    }

    #[test]
    fn subject_maps_to_topic_identity() {
        assert_eq!(
            subject_to_topic("events.transfer_posted"),
            "events.transfer_posted"
        );
    }
}
