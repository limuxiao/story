from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

class MHandler(BaseHTTPRequestHandler):

    def do_GET(self): 
        body=b'{"code":0,"msg":"success","data":{"token":"<KEY>"}}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        _ = self.wfile.write(body)
        print(f"served {self.path} from {self.client_address}", flush=True)
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", 8080), MHandler)
    server.serve_forever()