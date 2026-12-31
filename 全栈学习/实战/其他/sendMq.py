import pika
import time

def main():
    conn = pika.BlockingConnection(pika.ConnectionParameters(host='127.0.0.1', port=5672))
    ch = conn.channel()

    ch.queue_declare(queue='Names', durable=True)
    ch.confirm_delivery()

    for i in range(4):
        ch.basic_publish(exchange='', routing_key='Names', body=f'Hello World! sss --{i}', properties=pika.BasicProperties(delivery_mode=2))
        print(f'send message: Hello World!--{i}')
        time.sleep(3)

    conn.close()

    pass

if __name__ == '__main__':
    main()