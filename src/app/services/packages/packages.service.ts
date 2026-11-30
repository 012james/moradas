import { Injectable, inject, NgZone } from '@angular/core';
import { FirebaseApp } from '@angular/fire/app';
import { UserProfile } from '../../shared/models/user.model';
import {
  getFirestore,
  collection,
  addDoc,
  doc,
  updateDoc,
  query,
  where,
  orderBy,
  limit,
  Timestamp,
  onSnapshot
} from '@angular/fire/firestore';
import { Observable, shareReplay } from 'rxjs';
import { CarrierType, PackageItem } from '../../shared/models/package.model';

@Injectable({
  providedIn: 'root'
})
export class PackagesService {
  private app = inject(FirebaseApp);
  private ngZone = inject(NgZone);
  private db = getFirestore(this.app);
  private housePendingStreams = new Map<number, Observable<PackageItem[]>>();
  private sharedPendingPortaria$?: Observable<PackageItem[]>;

  private generatePin(): string {
    return Math.floor(1000 + Math.random() * 9000).toString();
  }

  async registerPackage(
    data: {
      houseNumber: number;
      recipientName: string;
      carrier: CarrierType;
      storageLocation?: string;
    },
    operator: UserProfile
  ): Promise<PackageItem> {
    const packagesRef = collection(this.db, 'packages');
    const expirationDate = new Date();
    expirationDate.setFullYear(expirationDate.getFullYear() + 1); // TTL de 1 ano

    const newPkg: Omit<PackageItem, 'id'> = {
      houseNumber: Number(data.houseNumber),
      recipientName: data.recipientName.trim(),
      carrier: data.carrier,
      storageLocation: data.storageLocation?.trim() || '',
      pickupPin: this.generatePin(),
      status: 'aguardando',
      receivedAt: Date.now(),
      receivedById: operator.id,
      receivedByName: operator.name,
      expireAt: Timestamp.fromDate(expirationDate)
    };

    const docRef = await addDoc(packagesRef, newPkg);

    return {
      id: docRef.id,
      ...newPkg
    };
  }

  getSharedPendingByHouse$(houseNumber: number | string): Observable<PackageItem[]> {
    const houseNum = Number(houseNumber);
    if (!this.housePendingStreams.has(houseNum)) {
      const stream$ = this.getPendingPackagesByHouse$(houseNum).pipe(
        shareReplay({ bufferSize: 1, refCount: true })
      );
      this.housePendingStreams.set(houseNum, stream$);
    }
    return this.housePendingStreams.get(houseNum)!;
  }

  // Lista em tempo real para a Portaria (apenas pendentes)
  getPendingPackages$(): Observable<PackageItem[]> {
    if (!this.sharedPendingPortaria$) {
      this.sharedPendingPortaria$ = new Observable<PackageItem[]>((observer) => {
        const q = query(
          collection(this.db, 'packages'),
          where('status', '==', 'aguardando')
        );

        let unsub: (() => void) | null = null;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;

        const startListener = () => {
          if (unsub) return;
          unsub = onSnapshot(
            q,
            (snapshot) => {
              const items = snapshot.docs
                .map((docSnap) => ({
                  id: docSnap.id,
                  ...docSnap.data()
                } as unknown as PackageItem))
                .sort((a, b) => (b.receivedAt || 0) - (a.receivedAt || 0));

              this.ngZone.run(() => observer.next(items));
            },
            (error) => this.ngZone.run(() => observer.error(error))
          );
        };

        const handleVisibilityChange = () => {
          if (document.hidden) {
            // Aguarda 20 min antes de derrubar o listener em bloqueios longos
            idleTimer = setTimeout(() => {
              if (unsub) {
                unsub();
                unsub = null;
              }
            }, 20 * 60 * 1000);
          } else {
            // Tablet desbloqueado: cancela o timer e religa se tiver sido pausado
            if (idleTimer) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
            startListener();
          }
        };

        startListener();

        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', handleVisibilityChange);
        }

        return () => {
          if (idleTimer) clearTimeout(idleTimer);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
          }
          if (unsub) {
            unsub();
            unsub = null;
          }
        };
      }).pipe(shareReplay({ bufferSize: 1, refCount: false }));
    }

    return this.sharedPendingPortaria$;
  }

  async confirmPickupWithPin(
    pkg: PackageItem,
    enteredPin: string,
    pickedUpByName: string,
    operator: UserProfile
  ): Promise<boolean> {
    if (pkg.pickupPin !== enteredPin.trim()) {
      return false;
    }

    const pkgRef = doc(this.db, 'packages', pkg.id);
    await updateDoc(pkgRef, {
      status: 'entregue',
      pickedUpAt: Date.now(),
      pickedUpByName: pickedUpByName.trim(),
      releasedById: operator.id,
      releasedByName: operator.name,
      validationMethod: 'pin'
    });
    return true;
  }

  async confirmPickupManual(
    pkgId: string,
    pickedUpByName: string,
    pickedUpByDoc: string,
    operator: UserProfile
  ): Promise<void> {
    const pkgRef = doc(this.db, 'packages', pkgId);
    await updateDoc(pkgRef, {
      status: 'entregue',
      pickedUpAt: Date.now(),
      pickedUpByName: pickedUpByName.trim(),
      pickedUpByDoc: pickedUpByDoc.trim(),
      releasedById: operator.id,
      releasedByName: operator.name,
      validationMethod: 'manual'
    });
  }

  // 1. Morador: encomendas aguardando retirada da casa
  getPendingPackagesByHouse$(houseNumber: number | string): Observable<PackageItem[]> {
    return new Observable((observer) => {
      const houseNum = Number(houseNumber);
      const q = query(
        collection(this.db, 'packages'),
        where('houseNumber', '==', houseNum),
        where('status', '==', 'aguardando')
      );

      const unsub = onSnapshot(
        q,
        (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as PackageItem[];
          list.sort((a: any, b: any) => (b.receivedAt || 0) - (a.receivedAt || 0));
          this.ngZone.run(() => observer.next(list));
        },
        (err) => {
          console.error('Erro ao buscar encomendas pendentes:', err);
          this.ngZone.run(() => observer.next([]));
        }
      );

      return () => unsub();
    });
  }

  // 2. Morador: últimas 15 encomendas já retiradas da casa
  getDeliveredPackagesByHouse$(
    houseNumber: number | string,
    maxLimit = 15
  ): Observable<PackageItem[]> {
    return new Observable((observer) => {
      const houseNum = Number(houseNumber);
      const q = query(
        collection(this.db, 'packages'),
        where('houseNumber', '==', houseNum),
        where('status', '==', 'entregue'),
        orderBy('pickedUpAt', 'desc'),
        limit(maxLimit)
      );

      const unsub = onSnapshot(
        q,
        (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as PackageItem[];
          this.ngZone.run(() => observer.next(list));
        },
        (err) => {
          console.error('Erro ao buscar histórico da casa (verifique o índice composto):', err);
          this.ngZone.run(() => observer.next([]));
        }
      );

      return () => unsub();
    });
  }

  // 3. Gestão/Portaria: histórico geral filtrado por período
  getDeliveredHistory$(
    startMs?: number,
    endMs?: number,
    maxLimit = 100
  ): Observable<PackageItem[]> {
    return new Observable<PackageItem[]>((observer) => {
      const constraints: any[] = [where('status', '==', 'entregue')];

      if (startMs !== undefined) {
        constraints.push(where('pickedUpAt', '>=', startMs));
      }
      if (endMs !== undefined) {
        constraints.push(where('pickedUpAt', '<=', endMs));
      }

      constraints.push(orderBy('pickedUpAt', 'desc'), limit(maxLimit));

      const q = query(collection(this.db, 'packages'), ...constraints);

      const unsub = onSnapshot(
        q,
        (snap) => {
          const list = snap.docs.map((d) => ({
            id: d.id,
            ...d.data()
          })) as PackageItem[];
          this.ngZone.run(() => observer.next(list));
        },
        (err) => {
          console.error('Erro ao buscar histórico de encomendas:', err);
          this.ngZone.run(() => observer.error(err));
        }
      );

      return () => unsub();
    });
  }
}