# Server Manager (SysOrbit v7)

Server Manager is a web-based dashboard and control panel for monitoring and managing Linux servers. It provides real-time system metrics, service management, process control, storage and network interface monitoring, and a web-based terminal. 

## Features
- **Real-time Metrics:** CPU, Memory, Swap, Disk I/O, Network I/O.
- **Service Management:** View, start, stop, restart systemd services.
- **Process Management:** View running processes and kill them.
- **Storage Management:** Monitor disk usage and unmount drives.
- **Network Interfaces:** View network stats and toggle interfaces up/down.
- **Web Terminal:** Access a full root shell directly from the web interface (powered by `ttyd`).

## Prerequisites
- A Linux environment (run as `root` for full capabilities, including PAM authentication, process management, and `systemctl` commands).
- `python3` and `python3-venv`.
- `ttyd` (optional, but required for the web terminal feature).

## Installation & Setup

1. **Install System Dependencies (`ttyd`)**
   The web-based terminal feature requires `ttyd` to be installed on your system.
   ```bash
   sudo systemctl start snapd
   sudo snap install ttyd --classic
   ```

2. **Clone the Repository**
   ```bash
   git clone https://github.com/samsoncharles/servermanager.git
   cd servermanager
   ```

3. **Create a Virtual Environment**
   It's highly recommended to use a virtual environment to manage dependencies:
   ```bash
   python3 -m venv myvenv
   source myvenv/bin/activate
   ```

4. **Install Dependencies**
   Install the required Python packages from `requirements.txt`. Key dependencies include `Flask`, `psutil`, and `python-pam`.
   ```bash
   pip install -r requirements.txt
   ```

## Running the Application

To run the application, you **must** run it as `root` so it can interact with PAM for authentication and manage system processes. Use `sudo` and the direct path to the python binary inside your virtual environment.

Before starting, ensure port 80 is not in use (e.g., stop apache2 if running):
```bash
sudo systemctl stop apache2
```

Start the application:
```bash
sudo /path/to/your/myvenv/bin/python app.py
```
*(If following the exact setup above from `/home/samson/run`, use: `sudo /home/samson/myvenv/bin/python app.py`)*

## Usage

1. Open your web browser and navigate to the server's IP address or `http://127.0.0.1:80`.
2. Login using the local `root` credentials.
3. Access the dashboard to view overview metrics, manage processes, services, storage, and access the web terminal.

## Screenshots

*(Screenshots will be added below)*
- ![Login Page](screenshots/login.png)
- ![Dashboard](screenshots/dashboard.png)
- ![CPU](screenshots/cpu.png)
- ![Processes](screenshots/processes.png)
- ![Services](screenshots/services.png)
- ![Files](screenshots/files.png)
- ![Logs](screenshots/logs.png)
