import pika
import time


def main():
    conn = pika.BlockingConnection(pika.ConnectionParameters(host='127.0.0.1', port=5672))
    ch = conn.channel()
    ch.queue_declare(queue='Names', durable=True)
    ch.basic_qos(prefetch_count=1)
    ch.basic_consume(queue='Names', on_message_callback=callback)
    ch.start_consuming()


def callback(ch, method, properties, body):
    print(f'Received {body}')
    time.sleep(5)
    ch.basic_ack(delivery_tag=method.delivery_tag)


if __name__ == '__main__':
    main()