'use client';

import { useState, useEffect, useRef } from 'react';
import { subscribeToCollection } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Select } from '@/components/ui/select';
import { Scan, Clock, MapPin, User } from 'lucide-react';
import { getDocuments, createDocument } from '@/lib/firebase';
import { calculateAttendanceStatus } from '@/lib/utils';
import { NotificationService } from '@/lib/notification-service';

export function AdminRFIDScanner() {
  const [rfidInput, setRfidInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const scanTimeout = useRef<NodeJS.Timeout | null>(null);
  const [selectedTeacher, setSelectedTeacher] = useState('');
  const [selectedClassroom, setSelectedClassroom] = useState('');
  const [isScanning, setIsScanning] = useState(false);
  const [lastScan, setLastScan] = useState<any>(null);
  const [teachers, setTeachers] = useState<any[]>([]);
  const [classrooms, setClassrooms] = useState<any[]>([]);
  const [scanHistory, setScanHistory] = useState<any[]>([]);

  useEffect(() => {
    // Fetch teachers and classrooms once
    const fetchData = async () => {
      try {
        const [teachersData, classroomsData] = await Promise.all([
          getDocuments('teachers'),
          getDocuments('classrooms'),
        ]);
        setTeachers(teachersData);
        setClassrooms(classroomsData);
      } catch (error) {
        console.error('Error fetching data:', error);
      }
    };
    fetchData();

    // Subscribe to attendance_logs for real-time scan history
    const unsubscribe = subscribeToCollection('attendance_logs', (data) => {
      // Sort by created_at desc, take last 10
      const sorted = data
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 10)
        .map((log) => {
          const teacher = teachers.find(t => t.id === log.teacher_id);
          const classroom = classrooms.find(c => c.id === log.classroom_id);
          return { ...log, teacher, classroom };
        });
      setScanHistory(sorted);
    });
    return () => unsubscribe && unsubscribe();
  }, [teachers, classrooms]);

  const handleRFIDScan = async (rfidOverride?: string) => {
    // Overload to support both Button onClick and manual scan
    const handleRFIDScan = async (eventOrRfid?: React.MouseEvent<HTMLButtonElement> | string) => {
      let value: string;
      if (typeof eventOrRfid === 'string') {
        value = eventOrRfid.trim();
      } else if (eventOrRfid && typeof eventOrRfid === 'object' && 'preventDefault' in eventOrRfid) {
        eventOrRfid.preventDefault();
        value = rfidInput.trim();
      } else {
        value = rfidInput.trim();
      }
      if (!value) return;

      // Find teacher by RFID
      const teacher = teachers.find(t => t.rfid_id === value);
      if (teacher) {
        setSelectedTeacher(teacher.id);
        setRfidInput('');
        // Refocus input for next scan
        if (inputRef.current) inputRef.current.focus();
      } else {
        alert('RFID not found. Please check the card or register the teacher first.');
        setRfidInput('');
        if (inputRef.current) inputRef.current.focus();
      }
    };

  const handleScan = async (scanType: 'in' | 'out') => {
    if (!selectedTeacher || !selectedClassroom) {
      alert('Please select both teacher and classroom');
      return;
    }

    setIsScanning(true);
    try {
      const now = new Date();
      const today = now.getDay();
      const currentTime = now.toTimeString().slice(0, 5);
      const currentDate = now.toISOString().split('T')[0];

      // Find all schedules for this teacher, classroom, and day
      const allSchedules = await getDocuments('schedules');
      const schedules = allSchedules.filter(schedule =>
        schedule.teacher_id === selectedTeacher &&
        schedule.classroom_id === selectedClassroom &&
        schedule.day_of_week === today
      );

      let matchingSchedule;
      if (scanType === 'in') {
        // For scan in, require current time to be within schedule window
        matchingSchedule = schedules.find(schedule => {
          const start = new Date(`2000-01-01T${schedule.start_time}`);
          const end = new Date(`2000-01-01T${schedule.end_time}`);
          const scan = new Date(`2000-01-01T${currentTime}`);
          return scan >= start && scan <= end;
        });
        if (!matchingSchedule) {
          alert('No matching schedule for this teacher, classroom, and time.');
          return;
        }
      } else {
        // For scan out, allow if there is any schedule for today
        matchingSchedule = schedules[0];
        if (!matchingSchedule) {
          alert('No schedule found for this teacher and classroom today.');
          return;
        }
      }

      // Get teacher and classroom details
      const teacher = teachers.find(t => t.id === selectedTeacher);
      const classroom = classrooms.find(c => c.id === selectedClassroom);

      // Calculate attendance status
      let status: 'on_time' | 'late' | 'absent' | 'early_leave' | 'timeout' = 'on_time';

      if (scanType === 'in') {
        status = calculateAttendanceStatus(
          currentTime,
          matchingSchedule.start_time,
          matchingSchedule.grace_period_minutes
        );
      } else {
        const endTime = new Date(`2000-01-01T${matchingSchedule.end_time}`);
        const scanTime = new Date(`2000-01-01T${currentTime}`);
        if (scanTime < endTime) {
          status = 'early_leave';
        } else {
          status = 'timeout';
        }
      }

      // Record attendance
      const attendanceData = {
        teacher_id: selectedTeacher,
        classroom_id: selectedClassroom,
        schedule_id: matchingSchedule.id,
        scan_time: currentTime,
        scan_type: scanType,
        status,
        date: currentDate,
        created_at: new Date().toISOString(),
      };
      
      const docId = await createDocument('attendance_logs', attendanceData);

      // Send notification if there's an irregularity
      if (scanType === 'in' && ['late', 'absent'].includes(status)) {
        await NotificationService.sendAttendanceIrregularity({
          teacherId: selectedTeacher,
          teacherName: teacher.name,
          className: classroom.name,
          classTime: matchingSchedule.start_time,
          status: status as 'late' | 'absent',
          date: currentDate
        });
      } else if (scanType === 'out' && status === 'early_leave') {
        await NotificationService.sendAttendanceIrregularity({
          teacherId: selectedTeacher,
          teacherName: teacher.name,
          className: classroom.name,
          classTime: matchingSchedule.start_time,
          status: 'early_leave',
          date: currentDate
        });
      }

      setLastScan({
        id: docId,
        ...attendanceData,
        teacher,
        classroom,
      });

      // Reset selections
      setSelectedTeacher('');
      setSelectedClassroom('');
    } catch (error) {
      console.error('Error recording attendance:', error);
      alert('Error recording attendance. Please try again.');
    } finally {
      setIsScanning(false);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'on_time':
        return <Badge variant="success">On Time</Badge>;
      case 'late':
        return <Badge variant="warning">Late</Badge>;
      case 'early_leave':
        return <Badge variant="warning">Early Leave</Badge>;
      case 'timeout':
        return <Badge variant="success">Timeout</Badge>;
      case 'absent':
        return <Badge variant="destructive">Absent</Badge>;
      default:
        return <Badge>{status}</Badge>;
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Scan className="h-5 w-5" />
              RFID Scanner
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <Label htmlFor="rfid">Scan RFID Card</Label>
              <div className="flex gap-2">
                <Input
                  id="rfid"
                  ref={inputRef}
                  value={rfidInput}
                  onChange={(e) => {
                    setRfidInput(e.target.value);
                    // If RFID is filled (e.g., 8+ chars), auto-scan
                    if (e.target.value.trim().length >= 8) {
                      if (scanTimeout.current) clearTimeout(scanTimeout.current);
                      scanTimeout.current = setTimeout(() => {
                        handleRFIDScan(e.target.value);
                        setRfidInput('');
                      }, 80); // short delay for keyboard wedge
                    }
                  }}
                  onBlur={() => {
                    // Always refocus for keyboard wedge
                    setTimeout(() => {
                      if (inputRef.current) inputRef.current.focus();
                    }, 50);
                  }}
                  placeholder="Tap RFID card here"
                  autoFocus
                  autoComplete="off"
                />
                <Button onClick={handleRFIDScan} disabled={!rfidInput.trim()}>
                  Scan
                </Button>
              </div>
            </div>

            <div>
              <Label htmlFor="teacher">Teacher</Label>
              <Select
                value={selectedTeacher}
                onChange={(e) => setSelectedTeacher(e.target.value)}
              >
                <option value="">Select teacher</option>
                {teachers.map((teacher) => (
                  <option key={teacher.id} value={teacher.id}>
                    {teacher.name} ({teacher.rfid_id})
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <Label htmlFor="classroom">Classroom</Label>
              <Select
                value={selectedClassroom}
                onChange={(e) => setSelectedClassroom(e.target.value)}
              >
                <option value="">Select classroom</option>
                {classrooms.map((classroom) => (
                  <option key={classroom.id} value={classroom.id}>
                    {classroom.name} - {classroom.location}
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex gap-2">
              <Button
                onClick={() => handleScan('in')}
                disabled={!selectedTeacher || !selectedClassroom || isScanning}
                className="flex-1"
              >
                {isScanning ? 'Recording...' : 'Scan In'}
              </Button>
              <Button
                onClick={() => handleScan('out')}
                disabled={!selectedTeacher || !selectedClassroom || isScanning}
                variant="outline"
                className="flex-1"
              >
                {isScanning ? 'Recording...' : 'Scan Out'}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Real-time Scan History */}
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Recent Scans (Real-time)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {scanHistory.length === 0 ? (
              <div className="text-gray-500 text-center">No scans yet.</div>
            ) : (
              scanHistory.map((scan, idx) => (
                <div key={scan.id || idx} className="flex items-center justify-between p-2 bg-gray-50 rounded">
                  <div>
                    <div className="font-medium text-sm">{scan.teacher?.name || 'Unknown'}</div>
                    <div className="text-xs text-gray-600">{scan.classroom?.name || 'Unknown'} • {scan.scan_type === 'in' ? 'In' : 'Out'}</div>
                  </div>
                  <div className="text-xs text-gray-500">
                    {scan.created_at ? new Date(scan.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : 'N/A'}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}